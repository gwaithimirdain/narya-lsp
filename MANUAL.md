# Using the Narya extension

## Processing a file

A file is processed when it is opened, and again a moment after each edit. With
`narya.autoProcess` off, it is processed only by the commands below.

Commands are processed one at a time, and the processed part of the file is highlighted. Editing
inside the processed part retracts back to the edit.

A command that fails is underlined in red, with Narya's message and error code. Processing goes
on after it, as when Narya loads a file: what the command defines counts as failed, and a later
command that only fails because of it reports nothing. The errors stay for as long as the
commands are processed.

A syntax error stops processing. It is underlined on the unexpected token, or on the incomplete
command when the error only shows at the next command or at the end of the file.

## Keys

The keys follow ProofGeneral's Narya mode. In a Narya file `Ctrl+C` starts a key sequence and
does not copy on its own. Every command is also in the command palette under "Narya:".

| Key | Command |
| --- | --- |
| `Ctrl+C Ctrl+N` | Process the next command |
| `Ctrl+C Ctrl+U` | Undo the last command |
| `Ctrl+C Enter` | Process up to the cursor, or retract back to it |
| `Ctrl+C Ctrl+B` | Process the whole file |
| `Ctrl+C Ctrl+R` | Retract the whole file |
| `Ctrl+C Ctrl+Space` | Solve the hole under the cursor |
| `Ctrl+C Ctrl+Y` | Split the hole under the cursor |
| `Ctrl+C Ctrl+A` | Search for terms that solve the hole |
| `Ctrl+C ;` | Normalize a term (`echo`) |
| `Ctrl+C :` | Synthesize a term's type (`synth`) |
| `Ctrl+C ,` | Show the context and type of the hole under the cursor |
| `Ctrl+C Ctrl+?` | Show the context and type of every open hole |
| `Ctrl+C Ctrl+J` / `Ctrl+K` | Next / previous hole |
| `Ctrl+C Ctrl+O` | Show the panel |

## The panel

The panel beside the editor shows:

- the response to the last command;
- **Errors**: the errors of the processed commands, each with its line, and last the syntax
  error that stopped processing;
- **Messages**: what the processed commands reported (definitions, warnings, `echo` output).
  Retracting a command removes its messages;
- the open goals, with the goal of the hole under the cursor first;
- suggestions and search results for that hole.

## Holes

When a command is processed, each `?` becomes an editable `¿ʔ` region.

- **Solve** (`Ctrl+C Ctrl+Space`): solves the hole with the term written in it, or asks for one
  if it is empty. The cursor moves to the first new hole.
- **Split** (`Ctrl+C Ctrl+Y`): with an empty hole, splits on the goal; with a term in the hole,
  splits on that term. The hole is solved with the result.
- **Normalize** and **synthesize** (`Ctrl+C ;` and `Ctrl+C :`): on a hole, they use the term
  written in it and the hole's context.

The lightbulb (`Ctrl+.`) and the hover of a hole offer the same actions.

## Suggestions

For the hole under the cursor, the panel lists terms that solve it. A click on one solves the
hole with it. Each suggestion has been checked against the goal.

| Kind | What is suggested |
| --- | --- |
| intro | What the goal's type calls for: a lambda, a tuple, a copattern match |
| refl | `refl` of a side of an identity type, when the sides are equal by computation |
| constructor | The constructors of the goal's datatype |
| context | A variable of the context, alone, applied to holes, or applied to other variables (`h y z`) |
| field | A field of a variable (`x .fst`), or a field of that (`s .tail .head`), applied in the same way |
| recursive | A call of the definition itself on something smaller |
| match | A match on a variable of the context |

A recursive call has the arguments that the definition has at the hole, with one or more replaced
by a part of it that a match uncovered (`plus m k` in the `suc. k` branch) or, inside a copattern
match, by a field of it (`map A B f (s .tail)`).

## Search

`Ctrl+C Ctrl+A` searches for terms built from the variables of the context and the definitions
in scope, including imported ones, with their fields and constructors. The panel lists:

- **complete** terms, without holes, such as `f (s .head)`;
- **partial** terms, a definition applied to holes, such as `id ?`.

A definition is tried only where its result type can match the goal. Complete terms that use a
variable of the context come first, then shorter ones.

When nothing in the context fits the goal as it is, the search first tries a match on a variable
of the context, or on two, and fills each branch from the context: `match e [ rfl. ↦ h y z ]`.
When the context does not fill a branch, a definition applied to the context is tried:
`match e [ rfl. ↦ inv (F c) y z s ]`.

Limits:

- The search stops after about three seconds; trying matches can take as long again.
- Terms have at most two applications inside one another.
- A branch of a match is filled by a variable, a field or a constructor, by one of these
  applied to up to three others, or by a definition applied to variables, fields and functions
  of the context applied once (`F c`).
- Notations and lambdas are not used.
- Narya does not solve holes by unification, so an argument that a later type depends on is
  found by trying candidates.

## Navigation

These work on the definitions, constructors and fields that the processed commands know, in the
file and in imported files. Local variables are not known; one that shadows a definition is
taken for it.

- **Go to Definition** (`F12` or Ctrl+click). A constructor or a field leads to the type that
  has it; if several types do, all are listed.
- **Hover** shows the type of a definition.
- **Go to Type Definition** leads to the definition at the head of its type.
- **Occurrences** of the name under the cursor are highlighted.

## Editing

- **Syntax highlighting** uses the rules of ProofGeneral's Narya mode. A rule matches within one
  line only.
- **Colours by meaning**: in the processed part, names are coloured as datatypes, records and
  codatatypes, other definitions, axioms, constructors or fields.
- **Unicode input**: type a backslash and an abbreviation, then pick the symbol with Enter or
  Tab. `\to` gives `→`, `\bN` gives `ℕ`, `\mapsto` gives `↦`, `\:=` gives `≔`, `\Ga` gives `α`,
  `\_0` gives `₀`. The full table is in `vscode-narya/src/input.ts`.
- **Reformatting**: each command is replaced by Narya's reformatted version when it is
  processed, and solving terms are inserted reformatted. `narya.reformat` turns this off.

## Type theories

HOTT is the default. A file that needs another type theory says so with an `option` command,
before any other command:

```text
option parametric p (rel, Br) ≔ 2
```

Narya fixes the type theory once, so when this command is changed, added or removed, the
extension starts Narya afresh for the file.

Narya's command-line options can be given on the first line, as for ProofGeneral. For the type
theory Narya has deprecated them in favour of `option`; if a file has both, they must agree.

```text
{` -*- narya-prog-args: ("-proofgeneral" "-parametric" "-direction" "p,rel,Br") -*- `}
```

Supported options:

- for the type theory: `-parametric`, `-arity`, `-direction`, `-internal`, `-external`, `-dtt`,
  the mode theories (`-discrete-coreflector`, `-spatial`, ...), `-modes`, `-modalities` and
  `-modalcells`;
- for how Narya displays terms: `-ascii`, `-show-implicits`, `-hide-notations`,
  `-show-unique-keys`, `-show-modes`, `-display-size` and `-variables`, and their opposites;
- `-source-only`.

The line is read when processing starts; after changing it, run "Narya: Restart Server". An
option that is not supported is reported in the panel.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| `narya.autoProcess` | on | Process a file when it is opened and after each edit |
| `narya.reformat` | on | Reformat each command as it is processed |
| `narya.serverPath` | empty | Path to another server executable; needs a window reload |

"Narya: Restart Server" stops the server process of the current file, also during a long
computation, and forgets what was processed in it.
