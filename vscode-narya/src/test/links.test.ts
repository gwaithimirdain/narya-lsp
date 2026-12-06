import * as assert from "node:assert/strict";
import { test } from "node:test";
import { commandArgs, commandLink } from "../links";

/** What VS Code does with a command link: the query is decoded as part of the URI, then again. */
function asVsCodeReadsIt(link: string): unknown[] {
  const query = new URL(link).search.slice(1);
  return JSON.parse(decodeURIComponent(decodeURIComponent(query)));
}

test("the arguments of a command link survive being percent-decoded twice", () => {
  const args = ["file:///home/me/study%20narya/100%25/3-holes.ny", "?14", "g ? ↦ %3F"];
  const link = commandLink("narya.solveWith", args);
  assert.match(link, /^command:narya\.solveWith\?/);
  const received = asVsCodeReadsIt(link);
  assert.equal(received.length, 1);
  assert.deepEqual(commandArgs(received[0] as string), args);
});

test("without the packing, the URI of a file in a folder with a space would arrive changed", () => {
  const uri = "file:///home/me/study%20narya/3-holes.ny";
  const plain = `command:narya.solveWith?${encodeURIComponent(JSON.stringify([uri]))}`;
  assert.notEqual(asVsCodeReadsIt(plain)[0], uri);
});
