import * as assert from "node:assert/strict";
import { test } from "node:test";
import { positionConverter } from "../positions";

test("positions and offsets convert both ways at every index", () => {
  const text = "axiom 𝔸 : Type\n\ndef id : A → A ≔ x ↦ x\nlast line";
  const at = positionConverter(text);
  for (let i = 0; i <= text.length; i++) assert.equal(at.offsetAt(at.positionAt(i)), i, `index ${i}`);
});

test("lines and characters are counted from zero, in UTF-16 code units", () => {
  const at = positionConverter("ab\n𝔸→c\n");
  assert.deepEqual(at.positionAt(0), { line: 0, character: 0 });
  assert.deepEqual(at.positionAt(2), { line: 0, character: 2 });
  // 𝔸 is two code units, → is one.
  assert.deepEqual(at.positionAt(6), { line: 1, character: 3 });
  assert.deepEqual(at.positionAt(8), { line: 2, character: 0 });
});

test("positions past the end of a line or of the text are clamped", () => {
  const at = positionConverter("ab\ncd");
  assert.equal(at.offsetAt({ line: 0, character: 10 }), 2);
  assert.equal(at.offsetAt({ line: 1, character: 10 }), 5);
  assert.equal(at.offsetAt({ line: 7, character: 0 }), 5);
  assert.deepEqual(at.positionAt(99), { line: 1, character: 2 });
});
