// Tokenizes Narya with the extension's TextMate grammar, using the same tokenizer as VS Code, and
// checks that each of ProofGeneral's font-lock rules (proofgeneral/narya-syntax.el) has a
// counterpart that highlights the same text.

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import * as oniguruma from "vscode-oniguruma";
import * as textmate from "vscode-textmate";

const root = path.join(__dirname, "..", "..");

async function loadGrammar(): Promise<textmate.IGrammar> {
  const wasm = fs.readFileSync(path.join(root, "node_modules", "vscode-oniguruma", "release", "onig.wasm"));
  await oniguruma.loadWASM(wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength));
  const registry = new textmate.Registry({
    onigLib: Promise.resolve({
      createOnigScanner: (patterns) => new oniguruma.OnigScanner(patterns),
      createOnigString: (s) => new oniguruma.OnigString(s),
    }),
    loadGrammar: async () =>
      textmate.parseRawGrammar(
        fs.readFileSync(path.join(root, "grammar", "narya.tmLanguage.json"), "utf8"),
        "narya.tmLanguage.json",
      ),
  });
  const grammar = await registry.loadGrammar("source.narya");
  assert.ok(grammar);
  return grammar;
}

const grammarPromise = loadGrammar();

// The tokens of some lines, each with its innermost scope, without the ".narya" suffix.  Adjacent
// tokens with the same scope (such as the quotes and contents of a string) are merged, text with
// only the root scope is split into words with scope "", and whitespace is dropped.
export async function tokenize(text: string): Promise<[string, string][]> {
  const grammar = await grammarPromise;
  const out: [string, string][] = [];
  let state = textmate.INITIAL;
  for (const line of text.split("\n")) {
    const r = grammar.tokenizeLine(line, state);
    let lastScope: string | undefined;
    for (const t of r.tokens) {
      const s = line.slice(t.startIndex, t.endIndex);
      const scope = t.scopes[t.scopes.length - 1].replace(/^source\.narya$/, "").replace(/\.narya$/, "");
      const prev = out[out.length - 1];
      if (scope === "") out.push(...s.split(/\s+/).filter((w) => w !== "").map((w): [string, string] => [w, ""]));
      else if (prev && scope === lastScope) prev[0] += s;
      else if (s.trim() !== "") out.push([s.trim(), scope]);
      lastScope = scope;
    }
    state = r.ruleStack;
  }
  return out;
}

// The scope of each listed piece of text, in order of appearance.
async function scopesOf(text: string, ...pieces: string[]): Promise<string[]> {
  const toks = await tokenize(text);
  return pieces.map((p) => {
    const i = toks.findIndex(([s]) => s === p);
    assert.ok(i >= 0, `no token "${p}" in ${JSON.stringify(toks)}`);
    const [, scope] = toks.splice(i, 1)[0];
    return scope;
  });
}

test("commands, and the built-in keywords and constants", async () => {
  assert.deepEqual(await scopesOf("echo Id Type refl sym", "echo", "Id", "Type", "refl", "sym"), [
    "keyword.control.command",
    "keyword.other.builtin",
    "keyword.other.builtin",
    "keyword.other.builtin",
    "keyword.other.builtin",
  ]);
  assert.deepEqual(await scopesOf("about f", "about"), ["keyword.control.command"]);
  assert.deepEqual(await scopesOf("echo x only lock key", "only", "lock", "key"), [
    "keyword.other.builtin",
    "keyword.other.builtin",
    "keyword.other.builtin",
  ]);
  // Only whole identifiers: these contain keywords but are not keywords.
  assert.deepEqual(await scopesOf("echo define_it def' x.end Types", "define_it", "def'", "x.end", "Types"), ["", "", "", ""]);
  // As in PG, the commands that don't belong in source files are not highlighted.
  assert.deepEqual(await scopesOf("show holes", "show"), [""]);
});

test("constants being defined", async () => {
  assert.deepEqual(await scopesOf("axiom A : Type", "axiom", "A"), ["keyword.control.command", "entity.name.function"]);
  assert.deepEqual(await scopesOf("def ℕ×ℕ : Type ≔ sig ()", "def", "ℕ×ℕ"), ["keyword.control.command", "entity.name.function"]);
  assert.deepEqual(await scopesOf("def even : ℕ → Type ≔ ? and odd : ℕ → Type ≔ ?", "and", "odd"), [
    "keyword.other.builtin",
    "entity.name.function",
  ]);
});

test("fields, in projections, sig types and tuples", async () => {
  assert.deepEqual(await scopesOf("echo s .tail .head", ".tail", ".head"), ["variable.other.property", "variable.other.property"]);
  assert.deepEqual(await scopesOf("def P ≔ sig ( fst : A, snd : B fst )", "sig", "fst", "snd"), [
    "keyword.other.builtin",
    "variable.other.property",
    "variable.other.property",
  ]);
  assert.deepEqual(await scopesOf("echo (fst ≔ a, snd := b)", "fst", "snd"), ["variable.other.property", "variable.other.property"]);
  // A qualified name is not a field.
  assert.deepEqual(await scopesOf("echo nat.plus", "nat.plus"), [""]);
});

test("constructors and numbers", async () => {
  assert.deepEqual(await scopesOf("echo suc. (nat.zero.) 12 3.5", "suc.", "nat.zero.", "12", "3.5"), [
    "constant.other.constructor",
    "constant.other.constructor",
    "constant.numeric",
    "constant.numeric",
  ]);
  assert.deepEqual(await scopesOf("echo x12 1x", "x12", "1x"), ["", ""]);
});

test("bound variables", async () => {
  // Abstractions, including the arguments of a constructor pattern, but not the constructor.
  assert.deepEqual(await scopesOf("def f ≔ x y ↦ match y [ zero. ↦ x | suc. n |-> n ]", "x y", "zero.", "n", "n"), [
    "variable.parameter",
    "constant.other.constructor",
    "variable.parameter",
    "",
  ]);
  assert.deepEqual(await scopesOf("def g ≔ x ⤇ x", "x", "x"), ["variable.parameter", ""]);
  // Let-bindings.
  assert.deepEqual(await scopesOf("echo let rec x ≔ a in let y ≔ x in y", "let rec", "x", "let", "y"), [
    "keyword.other.builtin",
    "variable.parameter",
    "keyword.other.builtin",
    "variable.parameter",
  ]);
  // Let-only bindings, also higher-dimensional ones, whose dimension is not highlighted.
  assert.deepEqual(await scopesOf("echo let only x : A ≔ a in x", "let only", "x"), ["keyword.other.builtin", "variable.parameter"]);
  for (const dim of ["⁽ᵉ⁾", "^^(e)"])
    assert.deepEqual(await scopesOf(`echo let${dim} only z : A ≔ a in b`, "let", "only", "z"), [
      "keyword.other.builtin",
      "keyword.other.builtin",
      "variable.parameter",
    ]);
  // Telescopes.
  assert.deepEqual(await scopesOf("def plus (m n : ℕ) : (x : ℕ) → ℕ ≔ ?", "m n", "x"), ["variable.parameter", "variable.parameter"]);
  // Self variables of codata.
  assert.deepEqual(await scopesOf("def S ≔ codata [ s ↦ .head : A ]", "s"), ["variable.parameter"]);
});

test("brackets and operators", async () => {
  assert.deepEqual(await scopesOf("def f : A → B ≔ [ (x) ]", "[", "(", ":", "→", "≔"), [
    "punctuation.section.brackets",
    "punctuation.section.brackets",
    "keyword.operator",
    "keyword.operator",
    "keyword.operator",
  ]);
});

test("holes, empty and with contents, numbered and nested", async () => {
  assert.deepEqual(await scopesOf("def f : A ≔ ?", "?"), ["invalid.illegal.hole"]);
  // The contents of a hole are not highlighted, except for nested holes and the ! that subdivides it.
  assert.deepEqual(
    await tokenize("def f ≔ ⁇3¿ def x ! ¿ y ʔ z ʔ"),
    [
      ["def", "keyword.control.command"],
      ["f", "entity.name.function"],
      ["≔", "keyword.operator"],
      ["⁇3¿", "invalid.illegal.hole"],
      ["def x", "meta.hole.contents"],
      ["!", "invalid.illegal.hole"],
      ["¿", "invalid.illegal.hole"],
      ["y", "meta.hole.contents"],
      ["ʔ", "invalid.illegal.hole"],
      ["z", "meta.hole.contents"],
      ["ʔ", "invalid.illegal.hole"],
    ],
  );
});

test("comments and strings", async () => {
  assert.deepEqual(await tokenize("def f ≔ a ` def g ≔ b"), [
    ["def", "keyword.control.command"],
    ["f", "entity.name.function"],
    ["≔", "keyword.operator"],
    ["a", ""],
    ["` def g ≔ b", "comment.line.backtick"],
  ]);
  // Block comments nest, and can span lines.
  const toks = await tokenize("{` a {` b `} def\nc `} def x");
  assert.deepEqual(toks.slice(-2), [
    ["def", "keyword.control.command"],
    ["x", "entity.name.function"],
  ]);
  assert.ok(toks.slice(0, -2).every(([, s]) => s === "comment.block"), JSON.stringify(toks));
  assert.deepEqual(await scopesOf('import "lib" | only x', '"lib"', "only"), ["string.quoted.double", "keyword.other.builtin"]);
});

test("every example file tokenizes, with every command keyword at the start of a line highlighted", async () => {
  const examples = path.join(root, "test");
  for (const f of fs.readdirSync(examples).filter((f) => f.endsWith(".ny"))) {
    const text = fs.readFileSync(path.join(examples, f), "utf8");
    const toks = await tokenize(text);
    const starts = text.split("\n").filter((l) => /^(def|axiom|echo|notation|import) /.test(l)).length;
    const highlighted = toks.filter(([s, scope]) => scope === "keyword.control.command" && /^(def|axiom|echo|notation|import)$/.test(s)).length;
    assert.ok(highlighted >= starts, `${f}: ${highlighted} < ${starts}`);
  }
});

if (process.argv.includes("--dump")) {
  void (async () => {
    for (const f of process.argv.slice(process.argv.indexOf("--dump") + 1)) {
      for (const [s, scope] of await tokenize(fs.readFileSync(f, "utf8"))) console.log(`${scope.padEnd(36)} ${s}`);
    }
  })();
}
