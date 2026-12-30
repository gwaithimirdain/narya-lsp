// Colours for the Narya text in the info panel: goals, the output of echo and synth, and the terms
// quoted in messages.  A webview cannot use the editor's TextMate grammar or its theme's token
// colours, so this is a small approximation of grammar/narya.tmLanguage.json: the same character
// classes, and only the rules that apply to terms (keywords, constructors, fields, numerals,
// holes, and the variables of a goal's context).  It returns HTML, with a class per kind of token.

// What an identifier is made of, as in the grammar (generate.py, class S): ASCII letters, digits,
// _ ' and . and every non-ASCII character but these.
const special = "≔⩴→↦⤇…⩲⁇¿ʔ";
const identChar = `[^\\x00-\\x26\\x28-\\x2D\\x2F\\x3A-\\x40\\x5B-\\x5E\\x60\\x7B-\\x7F${special}]`;
// The same without the dot, which separates the parts of a name.
const identNoDot = `[^\\x00-\\x26\\x28-\\x2F\\x3A-\\x40\\x5B-\\x5E\\x60\\x7B-\\x7F${special}]`;
/** One identifier, as the editor should pick it out under the cursor. */
export const identifier = new RegExp(`${identChar}+`, "u");

/** Where [name] first occurs in [text] as a whole identifier, or -1. */
export function findIdentifier(text: string, name: string): number {
  const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?<!${identChar})${quoted}(?!${identChar})`, "u").exec(text);
  return m ? m.index : -1;
}

/**
 * Where a constructor or a field called [name] (without its dot) is first written in [text], or
 * -1: "name." for a constructor, and for a field "name" with or without a dot before it and a
 * suffix after it, as in "fst : A" and ".trr.p : A".
 */
export function findMember(text: string, kind: "constructor" | "field", name: string): number {
  const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = kind === "constructor" ? `(?<!${identChar})${quoted}\\.(?!${identChar})` : `(?<!${identNoDot})${quoted}(?!${identNoDot})`;
  const m = new RegExp(pattern, "u").exec(text);
  return m ? m.index : -1;
}

const token = new RegExp(`\\?[0-9]*|⁇[0-9]*|[¿ʔ]|${identChar}+`, "gu");
const contextEntry = new RegExp(`^(\\s*)(${identChar}+)(?=\\s+(?::|≔|:=)(?:\\s|$))`, "u");

const builtins = new Set(["Type", "let", "rec", "only", "lock", "key", "in", "and", "match", "return", "sig", "data", "codata", "Id", "refl", "sym"]);

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const span = (kind: string, text: string) => `<span class="t-${kind}">${esc(text)}</span>`;

function kind(word: string): string | undefined {
  if (/^[?⁇¿ʔ]/u.test(word)) return "hole";
  if (builtins.has(word)) return "builtin";
  if (/^[0-9]+(\.[0-9]+)*$/.test(word)) return "number";
  if (word.length > 1 && word.startsWith(".")) return "field";
  if (word.length > 1 && word.endsWith(".")) return "constructor";
  return undefined;
}

/** One line of a term. */
function termLine(line: string): string {
  let out = "";
  let at = 0;
  for (const m of line.matchAll(token)) {
    const k = kind(m[0]);
    if (!k) continue;
    out += esc(line.slice(at, m.index)) + span(k, m[0]);
    at = m.index + m[0].length;
  }
  return out + esc(line.slice(at));
}

/** A term, such as what echo prints. */
export function term(text: string): string {
  return text.split("\n").map(termLine).join("\n");
}

/**
 * A goal as Narya prints it: a heading ("hole ?0:"), the context, one variable a line, a rule, and
 * the type.
 */
export function goal(text: string): string {
  let inContext = true;
  return text
    .split("\n")
    .map((line, i) => {
      if (i === 0 && /^hole \?[0-9]+:$/.test(line)) return span("heading", line);
      if (/^-{5,}$/.test(line)) {
        inContext = false;
        return span("rule", line);
      }
      const entry = inContext ? contextEntry.exec(line) : null;
      if (!entry) return termLine(line);
      const end = entry[0].length;
      return esc(entry[1]) + span("variable", entry[2]) + termLine(line.slice(end));
    })
    .join("\n");
}

/**
 * A message.  Narya puts the terms it quotes on lines of their own, indented, so those lines are
 * coloured as terms and the prose is left alone, apart from the name in "constant f defined",
 * which is made a link if [link] gives an address for it.
 */
export function message(text: string, link?: (name: string) => string | undefined): string {
  return text
    .split("\n")
    .map((line) => {
      if (/^\s/.test(line)) return termLine(line);
      const named = /^(constant|axiom) (\S+)( (?:defined|assumed)\b.*)$/u.exec(line);
      if (named) {
        const href = link?.(named[2]);
        const name = span("name", named[2]);
        return esc(named[1] + " ") + (href ? `<a href="${esc(href)}" title="Go to the definition">${name}</a>` : name) + esc(named[3]);
      }
      return esc(line);
    })
    .join("\n");
}

// ---- reading the text of a document ----

/** The parts of [text] that are code: outside comments (` to the end of the line, nested {` `}) and strings. */
export function codeSegments(text: string): [number, number][] {
  const segments: [number, number][] = [];
  let start = 0;
  let i = 0;
  const skipTo = (end: number) => {
    if (i > start) segments.push([start, i]);
    i = start = end;
  };
  while (i < text.length) {
    if (text.startsWith("{`", i)) {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        if (text.startsWith("{`", j)) (depth++, (j += 2));
        else if (text.startsWith("`}", j)) (depth--, (j += 2));
        else j++;
      }
      skipTo(j);
    } else if (text[i] === "`") {
      const end = text.indexOf("\n", i);
      skipTo(end < 0 ? text.length : end);
    } else if (text[i] === '"') {
      const end = text.indexOf('"', i + 1);
      skipTo(end < 0 ? text.length : end + 1);
    } else i++;
  }
  if (i > start) segments.push([start, i]);
  return segments;
}

/** Whether the first command of [text] is an "option" command, which says what its type theory is. */
export function startsWithOption(text: string): boolean {
  for (const [from, to] of codeSegments(text)) {
    const code = text.slice(from, to).trimStart();
    if (code !== "") return identifier.exec(code)?.[0] === "option" && code.startsWith("option");
  }
  return false;
}

/** Every identifier in the code of [text], with where it starts. */
export function identifiers(text: string): { start: number; word: string }[] {
  const found: { start: number; word: string }[] = [];
  const every = new RegExp(identifier.source, "gu");
  for (const [from, to] of codeSegments(text)) for (const m of text.slice(from, to).matchAll(every)) found.push({ start: from + m.index, word: m[0] });
  return found;
}

/** What an identifier is by its form alone, for the ones that are not names of constants. */
export function memberKind(word: string): "constructor" | "field" | "number" | undefined {
  const k = kind(word);
  return k === "constructor" || k === "field" || k === "number" ? k : undefined;
}

/**
 * The name at the head of a type as Narya prints it: of what is left of "(x : A) → B → F a b" after
 * its last arrow outside brackets, the first identifier.  Not for a type written with a notation,
 * whose first identifier is an argument.
 */
export function typeHead(type: string): string | undefined {
  let depth = 0;
  let from = 0;
  for (let i = 0; i < type.length; i++) {
    if ("([{".includes(type[i])) depth++;
    else if (")]}".includes(type[i])) depth--;
    else if (type[i] === "→" && depth === 0) from = i + 1;
  }
  const word = identifier.exec(type.slice(from))?.[0];
  return word && kind(word) === undefined ? word : undefined;
}
