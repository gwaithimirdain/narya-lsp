import * as assert from "node:assert/strict";
import { test } from "node:test";
import { indentStart, parseHoleMarkers } from "../reformat";

test("hole markers are stripped and located", () => {
  const r = parseHoleMarkers("def f : A → A ≔ x ↦ ⁇3¿ʔ");
  assert.equal(r.text, "def f : A → A ≔ x ↦ ¿ʔ");
  assert.deepEqual(r.holes, [{ number: 3, start: 20, end: 22 }]);
  assert.equal(r.text.slice(20, 22), "¿ʔ");
});

test("hole contents and nested unlabeled regions are kept", () => {
  const r = parseHoleMarkers("f ⁇1¿ g ¿ h ʔ ʔ ⁇12¿ʔ");
  assert.equal(r.text, "f ¿ g ¿ h ʔ ʔ ¿ʔ");
  assert.deepEqual(
    r.holes.map((h) => [h.number, r.text.slice(h.start, h.end)]),
    [
      [1, "¿ g ¿ h ʔ ʔ"],
      [12, "¿ʔ"],
    ],
  );
});

test("text without markers is unchanged", () => {
  assert.deepEqual(parseHoleMarkers("axiom A : Type"), { text: "axiom A : Type", holes: [] });
});

test("the indentation before a command belongs to it", () => {
  const text = "section s ≔\n  axiom A : Type\nend";
  const start = text.indexOf("axiom");
  assert.equal(indentStart(text, start), start - 2);
  assert.equal(indentStart("axiom", 0), 0);
});
