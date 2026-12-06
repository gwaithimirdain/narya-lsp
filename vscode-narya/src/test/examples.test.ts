// The example files (vscode-narya/test), stepped through with the
// probe as the server does for an editor: each must give the errors it is meant to show, and no
// others.  A parse error stops a file, so it is the last thing listed.  Skipped if the probe has
// not been built.

import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";

const probe = path.join(__dirname, "..", "..", "..", "server", "_build", "default", "bin", "probe.exe");
const examples = path.join(__dirname, "..", "..", "test");
const skip = fs.existsSync(probe) ? false : `probe not built at ${probe}`;

/** The codes of the errors that each example shows on purpose; "parse" marks a parse error. */
const intended: Record<string, string[]> = {
  "basic.ny": ["E0401"],
  "match.ny": ["E1300"],
  "mutual.ny": ["E0300"],
  "notations.ny": ["parse E0201"],
  "parse-errors.ny": ["parse E0200"],
  "sections.ny": ["E0300"],
  "transport.ny": ["E0802"],
};

test("every example gives the errors it is meant to show, and no others", { skip }, () => {
  // In a copy, so that compiling an imported file leaves nothing behind.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "narya-examples-"));
  try {
    fs.cpSync(examples, cwd, { recursive: true });
    const files = fs.readdirSync(cwd).filter((f) => f.endsWith(".ny")).sort();
    assert.ok(files.length >= 16, `only ${files.length} examples`);
    for (const file of files) {
      // The options of a file are on its first line, as for ProofGeneral.
      const first = fs.readFileSync(path.join(cwd, file), "utf8").split("\n")[0];
      const line = /narya-prog-args:\s*\((.*?)\)/.exec(first)?.[1] ?? "";
      const options = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]).filter((o) => o !== "-proofgeneral");
      const r = spawnSync(probe, [file, "--", ...options], { cwd, encoding: "utf8", maxBuffer: 1 << 26, timeout: 60000 });
      assert.equal(r.status, 0, `${file}: ${r.stderr.slice(-300)}`);
      const got: string[] = [];
      for (const l of r.stdout.split("\n").filter((l) => l.startsWith("{"))) {
        const e = JSON.parse(l);
        if (e.event === "command") for (const d of e.diagnostics) if (d.severity === "error" || d.severity === "bug") got.push(d.code);
        if (e.event === "parse_error") got.push(`parse ${e.diagnostic.code}`);
      }
      assert.deepEqual(got, intended[file] ?? [], file);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
