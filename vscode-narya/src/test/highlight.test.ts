import { test } from "node:test";
import * as assert from "node:assert/strict";
import { codeSegments, findIdentifier, findMember, goal, identifiers, startsWithOption, typeHead, identifier, message, term } from "../highlight";

const s = (kind: string, text: string) => `<span class="t-${kind}">${text}</span>`;

test("terms: keywords, constructors, fields, numerals and holes are coloured, names are not", () => {
  assert.equal(term("suc. n"), `${s("constructor", "suc.")} n`);
  assert.equal(term("(x .fst, 2)"), `(x ${s("field", ".fst")}, ${s("number", "2")})`);
  assert.equal(term("let y ≔ ? in Type"), `${s("builtin", "let")} y ≔ ${s("hole", "?")} ${s("builtin", "in")} ${s("builtin", "Type")}`);
  // An identifier that merely contains a keyword, and a qualified name.
  assert.equal(term("Typeᵉ eq.trr2 ℕ"), "Typeᵉ eq.trr2 ℕ");
});

test("terms are escaped", () => {
  assert.equal(term(`a < b & "c"`), "a &lt; b &amp; &quot;c&quot;");
});

test("goals: the heading, the context's variables and the rule are marked", () => {
  const text = "hole ?0:\n\nA : Type\ny ≔ 2 : ℕ\n" + "-".repeat(70) + "\nA → ℕ";
  assert.equal(
    goal(text),
    [
      s("heading", "hole ?0:"),
      "",
      `${s("variable", "A")} : ${s("builtin", "Type")}`,
      `${s("variable", "y")} ≔ ${s("number", "2")} : ℕ`,
      s("rule", "-".repeat(70)),
      "A → ℕ",
    ].join("\n"),
  );
});

test("goals: nothing after the rule is taken for a context entry", () => {
  const text = "hole ?1:\n\n" + "-".repeat(70) + "\nx : A";
  assert.ok(!goal(text).includes("t-variable"));
});

test("messages: only the quoted terms and a defined name are coloured", () => {
  assert.equal(message("constant f defined, containing 1 hole"), `constant ${s("name", "f")} defined, containing 1 hole`);
  // "in" and "match" are keywords in a term, but words in a sentence.
  assert.equal(message("match encountered outside case tree, wrapping in implicit let-binding"), "match encountered outside case tree, wrapping in implicit let-binding");
  assert.equal(message("term synthesized type\n  Type\nbut is being checked against type\n  ℕ"), `term synthesized type\n  ${s("builtin", "Type")}\nbut is being checked against type\n  ℕ`);
});

test("messages: a defined name becomes a link when there is an address for it", () => {
  assert.equal(
    message("constant f defined", (name) => `command:x?${name}&"`),
    `constant <a href="command:x?f&amp;&quot;" title="Go to the definition">${s("name", "f")}</a> defined`,
  );
  assert.equal(message("constant f defined", () => undefined), `constant ${s("name", "f")} defined`);
});

test("a name is found as a whole identifier, not inside a longer one", () => {
  assert.equal(findIdentifier("def id_⊤_iso (x : ⊤) : ⊤ ≔ x", "⊤"), "def id_⊤_iso (x : ".length);
  assert.equal(findIdentifier("def f.g : Type ≔ f", "f"), "def f.g : Type ≔ ".length);
  assert.equal(findIdentifier("def a+b : Type", "a+b"), 4);
  assert.equal(findIdentifier("def ff : Type", "f"), -1);
});

test("the identifier under the cursor includes dots and non-ASCII letters, and stops at brackets", () => {
  assert.equal(identifier.exec("(eq.trr2 ℕ)")?.[0], "eq.trr2");
  assert.equal(identifier.exec("→𝕗⊤]")?.[0], "𝕗⊤");
});

test("a constructor is found with its dot, a field with or without one and with a suffix", () => {
  const data = "def ℕsuc : Type ≔ data [ zero. | suc. (n : ℕsuc) ]";
  assert.equal(findMember(data, "constructor", "suc"), data.indexOf("suc. "));
  assert.equal(findMember(data, "constructor", "n"), -1);
  const sig = "def prod (first : Type) : Type ≔ sig ( fst : first, snd : B )";
  assert.equal(findMember(sig, "field", "fst"), sig.indexOf("fst :"));
  const codata = "def isFibrant (A : Type) : Type ≔ codata [ x .trr.p : A.0 → A.1 | x .liftr.p : A ]";
  assert.equal(findMember(codata, "field", "trr"), codata.indexOf("trr.p"));
  assert.equal(findMember(codata, "field", "lift"), -1);
});

test("identifiers are read from the code only, not from comments and strings", () => {
  const text = 'def a : Type ≔ b ` not c\n{` nor {` d `} e `} import "f" g\n';
  assert.deepEqual(codeSegments(text).map(([s, e]) => text.slice(s, e)), ["def a : Type ≔ b ", "\n", " import ", " g\n"]);
  assert.deepEqual(identifiers(text).map((i) => i.word), ["def", "a", "Type", "b", "import", "g"]);
  assert.deepEqual(identifiers("x ` y").map((i) => [i.start, i.word]), [[0, "x"]]);
  // An unclosed comment or string runs to the end.
  assert.deepEqual(identifiers('a {` b').map((i) => i.word), ["a"]);
  assert.deepEqual(identifiers('a "b').map((i) => i.word), ["a"]);
});

test("the head of a type is the first name after its last arrow outside brackets", () => {
  assert.equal(typeHead("ℕ"), "ℕ");
  assert.equal(typeHead("(A : Type) (x : A) → A → Vec A 3"), "Vec");
  assert.equal(typeHead("(f : A → B) → (isEquiv A B f)"), "isEquiv");
  // The universe has no definition to go to.
  assert.equal(typeHead("(A : Type) → Type"), undefined);
});

test("an option command is recognized only as the first command", () => {
  assert.equal(startsWithOption("option parametric p (rel, Br) ≔ 2\n"), true);
  assert.equal(startsWithOption("{` a comment `}\n\n` and another\n  option dtt\n"), true);
  assert.equal(startsWithOption("axiom A : Type\n\noption dtt\n"), false);
  assert.equal(startsWithOption("` option dtt\n"), false);
  assert.equal(startsWithOption("optional"), false);
  assert.equal(startsWithOption(""), false);
});
