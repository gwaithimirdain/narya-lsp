#!/usr/bin/env python3
"""Say whether narya-lsp is in step with Narya, and what to look at if it is not.

narya-lsp is built against one commit of Narya, named in narya-commit, and parts of it follow
Narya's own code: some are copies of it, some are written after it.  This compares that commit
with a later one (by default the HEAD of the Narya repository given) and reports, in Markdown:

1. what is out of step: things that can be compared mechanically, such as the command-line
   options (options.ml against bin/narya.ml), compared with the later commit;
2. copied code whose original has changed between the two commits, with the change;
3. the other files of Narya that narya-lsp was written after and that have changed;
4. the commits in between.

Usage: narya-sync.py NARYA-REPOSITORY [--to REV] [--from REV] [--report FILE]

--from stands in for the commit in narya-commit.  With GITHUB_OUTPUT set, as in a workflow, the
counts are written there too: behind, out_of_step, copied_changed, files_changed, latest.
Needs only Python 3 and git.  See ../.github/workflows/narya-sync.yml.
"""

import argparse
import difflib
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)


def ours(path):
    with open(os.path.join(ROOT, path), encoding="utf-8") as f:
        return f.read()


class Narya:
    def __init__(self, repo):
        self.repo = repo

    def git(self, *args, check=True):
        r = subprocess.run(["git", "-C", self.repo, *args], capture_output=True, text=True, encoding="utf-8")
        if check and r.returncode != 0:
            sys.exit(f"git {' '.join(args)} failed:\n{r.stderr}")
        return r.stdout

    def show(self, rev, path):
        """The file at that commit, or "" if it is not there."""
        return self.git("show", f"{rev}:{path}", check=False)


# ---- 1. what can be compared mechanically ----

# Narya's options that options.ml leaves out on purpose (see the comment at its top): they say
# what the narya executable is to do, or are for Narya's own tests.
OPTIONS_NOT_TAKEN = {
    "-version", "-interactive", "-i", "-exec", "-e", "-no-reformat", "--help", "-",
    "-fake-interact", "-number-metas", "-anonymous-metas", "-parenthesize-arguments",
    "-juxtapose-arguments", "-remove-spaces", "-use-ansi",
}  # fmt: skip

# Narya's reserved words that do not start a command.  The others are the commands, which
# Session.command_keywords lists.
TERM_KEYWORDS = {"let", "rec", "only", "lock", "key", "in", "and", "match", "return", "sig", "data", "codata", "_"}

# The libraries that are part of Narya, or of OCaml: not opam packages to install.
NOT_PACKAGES = {"util", "dim", "modal", "core", "parser", "top", "io", "hott", "unix", "threads.posix"}


def narya_mode_theories(narya_ml):
    """Each option that selects a mode theory: what it installs and what it requires."""
    theories = {}
    for m in re.finditer(r'\(\s*"(-[a-z-]+)",\s*(?:Arg\.)?Unit\s*\(fun \(\) ->(.*?)\),\s*"', narya_ml, re.S):
        name, body = m.group(1), m.group(2)
        install = re.search(r"install_mode_theory :=\s*(.*?);", body, re.S)
        if not install:
            continue
        install = re.sub(r" : [A-Za-z_.]+\)", ")", re.sub(r"\s+", " ", install.group(1)))
        external = re.search(r"external_ok := `(\w+)", body)
        theories[name] = (
            install,
            "hott_forbidden :=" in body,
            external.group(1) if external else "None",
            "arity_ok := `One" in body,
        )
    return theories


def our_mode_theories(options_ml):
    entry = r"\{\s*install = (.*?);\s*parametric = (\w+);\s*external_ok = `(\w+);\s*arity_one = (\w+);"
    theories = {}
    for m in re.finditer(r'\(\s*"(-[a-z-]+)",\s*' + entry, options_ml, re.S):
        theories[m.group(1)] = (re.sub(r"\s+", " ", m.group(2)), m.group(3) == "true", m.group(4), m.group(5) == "true")
    dtt = re.search(r"let dtt =\s*" + entry, options_ml, re.S)
    if dtt:
        theories["-dtt"] = (re.sub(r"\s+", " ", dtt.group(1)), dtt.group(2) == "true", dtt.group(3), dtt.group(4) == "true")
    return theories


def check_options(narya, rev):
    problems = []
    narya_ml = narya.show(rev, "bin/narya.ml")
    options_ml = ours("server/lib/options.ml")
    speclist = re.search(r"let speclist =\s*\[(.*?)\n  \]", narya_ml, re.S)
    if not speclist:
        return ["`bin/narya.ml` has no `speclist` any more: the options are defined in another way, and `server/lib/options.ml` has to be compared with it by hand."]
    theirs = set(re.findall(r'^\s*\(\s*"(-[^"]*)"', speclist.group(1), re.M))
    taken = set(re.findall(r'"(--?[a-z][a-z-]*)"', options_ml))
    for flag in sorted(theirs - taken - OPTIONS_NOT_TAKEN):
        problems.append(f"Narya has the option `{flag}`, which `server/lib/options.ml` does not know: a file that names it is refused.")
    for flag in sorted(taken - theirs):
        problems.append(f"`server/lib/options.ml` takes the option `{flag}`, which Narya no longer has.")
    for flag in sorted(OPTIONS_NOT_TAKEN - theirs):
        problems.append(f"`{flag}` is listed in `server/narya-sync.py` as an option that is left out on purpose, but Narya no longer has it.")
    there, here = narya_mode_theories(narya_ml), our_mode_theories(options_ml)
    fields = ("what it installs", "whether it requires -parametric", "whether it allows -external", "whether it requires -arity 1")
    for name in sorted(set(there) & set(here)):
        for field, a, b in zip(fields, there[name], here[name]):
            if a != b:
                problems.append(f"The mode theory `{name}` differs in {field}: Narya has `{a}`, `server/lib/options.ml` has `{b}`.")
    return problems


def check_commands(narya, rev):
    lexer = narya.show(rev, "lib/parser/lexer.ml")
    table = re.search(r"let get_reserved_word = function(.*?)\n\n", lexer, re.S)
    if not table:
        return ["`lib/parser/lexer.ml` has no `get_reserved_word` any more: `command_keywords` in `server/lib/session.ml` has to be compared with Narya's commands by hand."]
    reserved = set(re.findall(r'\|\s*"([^"]+)"\s*->', table.group(1)))
    listed = re.search(r"let command_keywords =\s*\[(.*?)\]", ours("server/lib/session.ml"), re.S)
    listed = set(re.findall(r'"([^"]+)"', listed.group(1)))
    problems = []
    for word in sorted(reserved - TERM_KEYWORDS - listed):
        problems.append(
            f"Narya has a new reserved word, `{word}`. If it starts a command, add it to `command_keywords` in `server/lib/session.ml`"
            " (and to `commands` in `vscode-narya/grammar/generate.py` if it can be written in a file); if not, to `TERM_KEYWORDS` in `server/narya-sync.py`."
        )
    for word in sorted(listed - reserved):
        problems.append(f"`command_keywords` in `server/lib/session.ml` has `{word}`, which is no longer a reserved word of Narya.")
    # The commands that ProofGeneral colours are those that the grammar colours.
    syntax = narya.show(rev, "proofgeneral/narya-syntax.el")
    pg = re.search(r'\(defconst narya-commands\s*"\\\\_<\\\\\((.*?)\\\\\)\\\\_>"', syntax, re.S)
    grammar = re.search(r"^commands = \[(.*?)\]", ours("vscode-narya/grammar/generate.py"), re.M)
    if pg and grammar:
        pg = set(pg.group(1).split("\\\\|"))
        grammar = set(re.findall(r'"([^"]+)"', grammar.group(1)))
        if pg != grammar:
            only = lambda s: ", ".join(f"`{w}`" for w in sorted(s)) or "none"  # noqa: E731
            problems.append(
                f"The commands that ProofGeneral highlights are not those of `vscode-narya/grammar/generate.py`: only in Narya: {only(pg - grammar)}; only here: {only(grammar - pg)}."
            )
    else:
        problems.append("`narya-commands` was not found in `proofgeneral/narya-syntax.el`, or `commands` in `vscode-narya/grammar/generate.py`: compare them by hand.")
    return problems


def check_packages(narya, rev):
    needed = set()
    for lib in narya.git("ls-tree", "--name-only", f"{rev}:lib").split():
        dune = narya.show(rev, f"lib/{lib}/dune")
        for m in re.finditer(r"\((?:libraries|pps)\s+([^)]*)\)", dune):
            needed |= set(m.group(1).split())
    installed = {p.split(".")[0] for p in ours("server/opam-packages").split()}
    return [
        f"Narya's libraries now use `{p}`, which is not in `server/opam-packages`: the builds for macOS and Windows will fail."
        for p in sorted(needed - NOT_PACKAGES - installed)
    ]


# ---- 2. copied code ----


def between(start, end):
    def region(text):
        i = text.find(start)
        j = text.find(end, i + 1) if i >= 0 else -1
        return text[i:j] if j >= 0 else None

    return region


# (the file in Narya, what part of it, how to cut it out, what follows it here)
COPIED = [
    (
        "lib/parser/command.ml",
        "the `Solve` case of `execute`",
        between("\n  | Solve data ->\n      let (Found_hole", "\n  | Split data ->"),
        "`attempt` in `server/lib/session.ml`, which checks a term as `solve` does, but as a trial",
    ),
    (
        "bin/narya.ml",
        "the checks on the options, after `Arg.parse`",
        between("  Arg.parse speclist anon_arg usage_msg;", "    Bwd.is_empty !inputs"),
        "the checks at the end of `configure` in `server/lib/options.ml`",
    ),
    (
        "lib/top/top.ml",
        "the flags and how Narya starts (up to `run_top`'s main handler)",
        between("(* Global flags", "(* We have to put the main Reporter.run"),
        "`setup` in `server/lib/session.ml` and the flags that `server/lib/options.ml` sets",
    ),
]

# ---- 3. files that narya-lsp was written after ----

FOLLOWED = [
    ("bin/narya.ml", "`server/lib/options.ml` (the options) and `collecting` in `server/lib/session.ml` (how errors are handled around a command)"),
    ("lib/parser/command.ml", "`server/lib/session.ml`: `execute`, `attempt`, `split`, and what is read from the output of `show hole`"),
    ("lib/parser/lexer.ml", "`server/lib/parse_errors.ml`, which knows Narya's comments, and `command_keywords`"),
    ("lib/parser/print.ml", "`vscode-narya/src/reformat.ts`, which reads the holes that Narya prints as `⁇N¿ʔ`"),
    ("proofgeneral/narya-syntax.el", "`vscode-narya/grammar/generate.py` and `vscode-narya/src/highlight.ts`: the highlighting rules"),
    ("proofgeneral/narya.el", "the keys in `vscode-narya/package.json` and the interaction in `vscode-narya/src/session.ts`"),
]


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("repo")
    parser.add_argument("--to", default="HEAD")
    parser.add_argument("--from", dest="pinned")
    parser.add_argument("--report")
    args = parser.parse_args()

    narya = Narya(args.repo)
    pinned = narya.git("rev-parse", (args.pinned or ours("server/narya-commit").strip()) + "^{commit}").strip()
    latest = narya.git("rev-parse", args.to + "^{commit}").strip()
    behind = int(narya.git("rev-list", "--count", f"{pinned}..{latest}"))
    date = lambda rev: narya.git("show", "-s", "--format=%ad", "--date=short", rev).strip()  # noqa: E731
    link = lambda rev: f"[`{rev[:8]}`](https://github.com/gwaithimirdain/narya/commit/{rev})"  # noqa: E731

    out_of_step = check_options(narya, latest) + check_commands(narya, latest) + check_packages(narya, latest)

    copied = []
    for path, what, region, here in COPIED:
        old, new = region(narya.show(pinned, path)), region(narya.show(latest, path))
        if old is None or new is None:
            if narya.show(pinned, path) != narya.show(latest, path):
                copied.append((path, what, here, "It could not be found in the file as it used to be written: compare by hand."))
        elif old != new:
            lines = list(difflib.unified_diff(old.splitlines(), new.splitlines(), "narya-lsp follows", "Narya now", lineterm="", n=2))
            # An issue cannot be longer than 65536 characters.
            if len(lines) > 150:
                lines = lines[:150] + [f"… and {len(lines) - 150} more lines"]
            diff = "\n".join(line[:400] for line in lines)
            copied.append((path, what, here, f"```diff\n{diff}\n```"))

    files = []
    for path, here in FOLLOWED:
        stat = narya.git("diff", "--shortstat", pinned, latest, "--", path).strip()
        if stat:
            files.append((path, re.sub(r"^1 file changed, ", "", stat), here))

    r = []
    if behind == 0 and not out_of_step:
        r.append(f"narya-lsp is in step with Narya: it is built against {link(pinned)} ({date(pinned)}), which is the latest commit.")
    else:
        if behind:
            compare = f"https://github.com/gwaithimirdain/narya/compare/{pinned[:8]}...{latest[:8]}"
            r.append(
                f"Narya is **{behind} commit{'s' if behind != 1 else ''}** ahead of the one narya-lsp is built against: "
                f"{link(pinned)} ({date(pinned)}) → {link(latest)} ({date(latest)}). [All changes]({compare})."
            )
        else:
            r.append(f"narya-lsp is built against the latest commit of Narya, {link(pinned)}, but does not agree with it.")
        r.append("")
        r.append("| | |\n| --- | --- |")
        r.append(f"| Out of step, to fix | {len(out_of_step)} |")
        r.append(f"| Copied code whose original changed, to compare | {len(copied)} |")
        r.append(f"| Other files that narya-lsp follows and that changed, to look at | {len(files)} |")

    r.append("\n## Out of step\n")
    if out_of_step:
        r.append("These were compared with the latest commit and do not agree with it.\n")
        r += [f"- {p}" for p in out_of_step]
    else:
        r.append("Nothing: the options, the mode theories, the commands and the packages agree with the latest commit.")

    if behind:
        r.append("\n## Copied code whose original changed\n")
        if copied:
            r.append("narya-lsp has its own version of each of these. Narya's has changed since the commit narya-lsp is built against, so ours may have to change in the same way. The tests do not tell.\n")
            for path, what, here, change in copied:
                r.append(f"### `{path}`: {what}\n\nHere: {here}.\n\n{change}\n")
        else:
            r.append("None of it has changed.")

        r.append("\n## Other files that narya-lsp follows\n")
        if files:
            r.append("These changed. Most changes to them do not matter here; the tests catch some of those that do.\n")
            r.append("| File in Narya | Changed | What follows it here |\n| --- | --- | --- |")
            for path, stat, here in files:
                url = f"https://github.com/gwaithimirdain/narya/compare/{pinned[:8]}...{latest[:8]}"
                r.append(f"| [`{path}`]({url}) | {stat} | {here} |")
        else:
            r.append("None of them has changed.")

        log = narya.git("log", "--no-merges", "--format=- %h %ad %s", "--date=short", f"{pinned}..{latest}").strip().split("\n")
        shown = log[:60]
        r.append(f"\n<details><summary>The commits ({len(log)}, without merges)</summary>\n")
        r += shown
        if len(log) > len(shown):
            r.append(f"- … and {len(log) - len(shown)} more")
        r.append("\n</details>")

        r.append("\n## To catch up\n")
        r.append(f"1. Put `{latest}` in `server/narya-commit`.")
        r.append("2. Fix what is out of step, and compare the copied code that changed.")
        r.append("3. Change the commit named in the comment at the top of `server/lib/options.ml`.")
        r.append("4. Build and run the tests (see DEVELOPMENT.md); `server/narya-sync.py` then reports nothing more.")

    report = "\n".join(r) + "\n"
    if args.report:
        with open(args.report, "w", encoding="utf-8") as f:
            f.write(report)
    else:
        sys.stdout.write(report)
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as f:
            f.write(f"behind={behind}\nout_of_step={len(out_of_step)}\ncopied_changed={len(copied)}\nfiles_changed={len(files)}\nlatest={latest}\npinned={pinned}\n")


if __name__ == "__main__":
    main()
