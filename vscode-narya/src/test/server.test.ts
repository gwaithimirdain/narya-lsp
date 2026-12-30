// Drives the real language server over LSP, as the extension's language client does: open a
// document, process it command by command, solve a hole, query in its context, undo, and replay.
// Skipped if the server has not been built.

import * as assert from "node:assert/strict";
import { ChildProcessWithoutNullStreams, execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMessageConnection, MessageConnection, ResponseError, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";
import { DocumentServer } from "../client";
import { positionConverter } from "../positions";
import { ExecCommand, ExecResult, Method, Position, Range, WorkerExited } from "../protocol";

const server = path.join(__dirname, "..", "..", "..", "server");
// The example files that come with the extension, some of which the tests process.
const examples = path.join(__dirname, "..", "..", "test");
// NARYA_LSP_SERVER names another server to test, such as the static one made for the package.
const exe = process.env.NARYA_LSP_SERVER || path.join(server, "_build", "default", "bin", "server.exe");
const skip = fs.existsSync(exe) ? false : `server not built at ${exe}`;

interface LspDiagnostic {
  range: Range;
  severity: number;
  code?: string;
  source: string;
  message: string;
  relatedInformation?: { location: { uri: string; range: Range }; message: string }[];
}

/** An open document, as an editor would hold it. */
class Doc {
  version = 1;
  readonly narya: DocumentServer;

  constructor(
    private readonly lsp: Lsp,
    readonly uri: string,
    public text: string,
  ) {
    this.narya = new DocumentServer((method, params) => lsp.conn.sendRequest(method, params), uri);
  }

  slice(r: Range): string {
    const at = positionConverter(this.text);
    return this.text.slice(at.offsetAt(r.start), at.offsetAt(r.end));
  }

  position(offset: number): Position {
    return positionConverter(this.text).positionAt(offset);
  }

  /** The position of the first occurrence of [needle]. */
  find(needle: string): Position {
    const i = this.text.indexOf(needle);
    assert.ok(i >= 0, `no "${needle}" in the document`);
    return this.position(i);
  }

  /** Replace text[start, end) by [insert], telling the server only about that change. */
  async edit(start: number, end: number, insert: string) {
    const range = { start: this.position(start), end: this.position(end) };
    this.text = this.text.slice(0, start) + insert + this.text.slice(end);
    this.version++;
    await this.lsp.conn.sendNotification("textDocument/didChange", {
      textDocument: { uri: this.uri, version: this.version },
      contentChanges: [{ range, text: insert }],
    });
  }

  exec(from: Position, keep = false): Promise<ExecResult> {
    return this.narya.exec(from, this.version, keep);
  }

  /**
   * Process every command from the start, or with [stopAtFailure], up to the first one that fails,
   * as an editor does.  A parse error fails the test.
   */
  async execAll(stopAtFailure = false): Promise<ExecCommand[]> {
    const steps: ExecCommand[] = [];
    let from: Position = { line: 0, character: 0 };
    for (;;) {
      const r = await this.exec(from);
      if (r.eof) return steps;
      assert.ok(!("parseError" in r), `unexpected parse error: ${JSON.stringify(r)}`);
      steps.push(r);
      if (stopAtFailure && !r.ok) return steps;
      from = r.range.end;
    }
  }

  /** The diagnostics the server has published for this document, once it has caught up with us. */
  async diagnostics(): Promise<LspDiagnostic[]> {
    // Messages are answered in order, so the answer to a request comes after every notification
    // caused by what we sent before it.  A request about the document would clear its diagnostics.
    await this.lsp.conn.sendRequest("narya/nothing").catch(() => undefined);
    return this.lsp.diagnostics.get(this.uri) ?? [];
  }
}

/** A running server, and the client side of the connection to it. */
class Lsp {
  readonly child: ChildProcessWithoutNullStreams;
  readonly conn: MessageConnection;
  readonly stderr: string[] = [];
  readonly diagnostics = new Map<string, LspDiagnostic[]>();
  readonly exited: WorkerExited[] = [];
  private nextDoc = 0;

  constructor() {
    this.child = spawn(exe, []);
    this.child.stderr.on("data", (d) => this.stderr.push(String(d)));
    this.conn = createMessageConnection(new StreamMessageReader(this.child.stdout), new StreamMessageWriter(this.child.stdin));
    this.conn.onNotification("textDocument/publishDiagnostics", (p: { uri: string; diagnostics: LspDiagnostic[] }) => {
      this.diagnostics.set(sameUri(p.uri), p.diagnostics);
    });
    this.conn.onNotification(Method.workerExited, (e: WorkerExited) => void this.exited.push({ ...e, uri: sameUri(e.uri) }));
    this.conn.onNotification("window/logMessage", (p: { message: string }) => void this.stderr.push(p.message));
    this.conn.listen();
  }

  async initialize() {
    const result = await this.conn.sendRequest<{ capabilities: Record<string, unknown> }>("initialize", {
      processId: process.pid,
      rootUri: null,
      capabilities: {},
    });
    await this.conn.sendNotification("initialized", {});
    return result;
  }

  /** Open a document.  It is not on disk; [dir] is the directory it claims to be in. */
  async open(text: string, dir = server): Promise<Doc> {
    const uri = sameUri(pathToFileURL(path.join(dir, `unsaved-${this.nextDoc++}.ny`)).toString());
    await this.conn.sendNotification("textDocument/didOpen", { textDocument: { uri, languageId: "narya", version: 1, text } });
    return new Doc(this, uri, text);
  }

  async stop() {
    await this.conn.sendRequest("shutdown");
    await this.conn.sendNotification("exit");
    this.conn.dispose();
    this.child.kill();
  }
}

/** One spelling for a file's URI.  On Windows the server writes file:///d%3A/dir for what Node
    writes as file:///D:/dir, and both name the same file. */
function sameUri(uri: string): string {
  const file = fileURLToPath(uri);
  return pathToFileURL(process.platform === "win32" ? file.toLowerCase() : file).toString();
}

/** The same for a path, which on Windows may also be given by its short name (RUNNER~1). */
function samePath(file: string): string {
  const real = fs.realpathSync.native(file);
  return process.platform === "win32" ? real.toLowerCase() : real;
}

/** Run a test against a fresh, initialized server. */
function withServer(name: string, body: (lsp: Lsp) => Promise<void>, skipIt: string | false = skip) {
  test(name, { skip: skipIt }, async () => {
    const lsp = new Lsp();
    try {
      await lsp.initialize();
      await body(lsp);
    } finally {
      await lsp.stop();
    }
  });
}

withServer("the server announces incremental sync and UTF-16 positions", async (lsp) => {
  const again = new Lsp();
  try {
    const r = await again.initialize();
    assert.deepEqual(r.capabilities, { positionEncoding: "utf-16", textDocumentSync: { openClose: true, change: 2 } });
  } finally {
    await again.stop();
  }
  await assert.rejects(lsp.conn.sendRequest("nonsense"), ResponseError);
});

withServer("a file with Windows line endings is processed alike", async (lsp) => {
  const text = fs.readFileSync(path.join(examples, "basic.ny"), "utf8");
  const unix = await lsp.open(text);
  const windows = await lsp.open(text.replace(/\n/g, "\r\n"));
  const expected = await unix.execAll();
  const steps = await windows.execAll();
  assert.deepEqual(
    steps.map((r) => [r.ok, windows.slice(r.range).replace(/\r\n/g, "\n")]),
    expected.map((r) => [r.ok, unix.slice(r.range)]),
  );
  // A position is a line and a character in it, so the positions are the same too.
  assert.deepEqual(
    steps.map((r) => [r.range, r.holes, r.diagnostics.map((d) => d.range)]),
    expected.map((r) => [r.range, r.holes, r.diagnostics.map((d) => d.range)]),
  );
  assert.equal(windows.slice(steps[5].holes[0].range), "?");
});

withServer("a file processes command by command, then solve, echo, undo and replay", async (lsp) => {
  const doc = await lsp.open(fs.readFileSync(path.join(examples, "basic.ny"), "utf8"));
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.map((r) => doc.slice(r.range).split("\n")[0]),
    [
      "axiom A : Type",
      "axiom a : A",
      "def id : A → A ≔ x ↦ x",
      "echo id a",
      "def bad : A ≔ id",
      "def withhole : A → A ≔ ?",
      'notation "★" ≔ a',
      "def usesnotation : A ≔ id ★",
    ],
  );
  assert.deepEqual(
    steps.map((r) => r.ok),
    [true, true, true, true, false, true, true, true],
  );
  // A failing command leaves the instant where it was.
  assert.equal(steps[4].instantBefore, steps[4].instantAfter);
  assert.match(steps[3].output, /a\s*:\s*A/);
  assert.deepEqual(
    steps[5].holes.map((h) => h.number),
    [0],
  );
  assert.equal(doc.slice(steps[5].holes[0].range), "?");
  assert.deepEqual(
    steps[7].goals.map((g) => g.hole),
    ["?0"],
  );

  // Solve the hole with a term that has a hole of its own; its position is relative to the term,
  // in UTF-16 code units (↦ is three bytes but one unit).
  const term = "x ↦ id ?";
  const solved = await doc.narya.command(`solve 0 24 := ${term}`);
  assert.equal(solved.ok, true, JSON.stringify(solved.diagnostics));
  assert.equal(solved.holes.length, 1);
  assert.equal(term.slice(solved.holes[0].start, solved.holes[0].end), "?");
  assert.deepEqual(
    solved.goals.map((g) => g.hole),
    ["?1"],
  );

  const echoed = await doc.narya.command("echo in 1 x");
  assert.equal(echoed.ok, true);
  assert.match(echoed.output, /x\s*:\s*A/);

  const bad = await doc.narya.command("solve 1 0 := a a");
  assert.equal(bad.ok, false);
  assert.ok(bad.diagnostics.some((d) => d.severity === "error"));
  // Their ranges would be positions in the command, not in the document.
  assert.ok(bad.diagnostics.every((d) => d.range === null));

  // Undo back to before "def withhole", then replay it from its start.
  const undone = await doc.narya.undoTo(steps[5].instantBefore);
  assert.equal(undone.instant, steps[5].instantBefore);
  assert.deepEqual(undone.goals, []);
  const again = await doc.exec(steps[5].range.start);
  assert.ok(!again.eof && !("parseError" in again));
  assert.deepEqual(again.range, steps[5].range);
  assert.equal(again.instantAfter, steps[5].instantAfter);

  await assert.rejects(doc.narya.undoTo("99"), ResponseError);
  assert.deepEqual(lsp.stderr, []);
});

withServer("a parse error is reported with its position and does not kill the worker", async (lsp) => {
  const doc = await lsp.open("axiom A : Type\n\ndef f : A ≔ )(\n\naxiom b : A\n");
  const first = await doc.exec(doc.position(0));
  assert.ok(!first.eof && !("parseError" in first) && first.ok);
  const second = await doc.exec(first.range.end);
  assert.ok(!second.eof && "parseError" in second);
  assert.equal(doc.slice(second.parseError.range!), ")");
  // The server knows where the command starts even though it did not parse.
  assert.deepEqual(second.start, doc.find("def f"));
  // Skipping past the bad command by hand still works.
  const third = await doc.exec(doc.find("axiom b"));
  assert.ok(!third.eof && !("parseError" in third) && third.ok);
});

withServer("commands that end in a fixed token, like section, are delimited correctly", async (lsp) => {
  const doc = await lsp.open("axiom A : Type\n\nsection s ≔\n\n  def f : A → A ≔ x ↦ ?\n\nend\n\nsection t ≔ end\n\naxiom b : A");
  const steps = await doc.execAll();
  assert.ok(steps.every((r) => r.ok));
  assert.deepEqual(
    steps.map((r) => doc.slice(r.range)),
    ["axiom A : Type", "section s ≔", "def f : A → A ≔ x ↦ ?", "end", "section t ≔", "end", "axiom b : A"],
  );
  // The reformatted command carries the section's indentation and marks its hole.
  assert.equal(steps[2].reformatted, "  def f : A → A ≔ x ↦ ⁇0¿ʔ");
});

withServer("a stray token after a command fails that command, without executing it", async (lsp) => {
  const doc = await lsp.open("axiom A : Type\naxiom x : A\necho x )\n");
  const first = await doc.exec(doc.position(0));
  assert.ok(!first.eof && !("parseError" in first));
  const second = await doc.exec(first.range.end);
  assert.ok(!second.eof && !("parseError" in second));
  // The parser is content with "echo x"; the server must not run it and fail on ")" afterwards.
  const third = await doc.exec(second.range.end);
  assert.ok(!third.eof && "parseError" in third, JSON.stringify(third));
  assert.equal(third.parseError.code, "E0200");
  assert.equal(doc.slice(third.parseError.range!), ")");
  assert.deepEqual(third.parseError.range!.start, doc.find(")"));
  // With the token removed, the same command runs.
  const stray = doc.text.indexOf(" )");
  await doc.edit(stray, stray + 2, "");
  const fixed = await doc.exec(second.range.end);
  assert.ok(!fixed.eof && !("parseError" in fixed));
  assert.match(fixed.output, /x\s*:\s*A/);
});

withServer("an import is undone by retracting past it, and redone by replaying", async (lsp) => {
  try {
    // The worker runs in the document's directory, so that the import resolves.
    const doc = await lsp.open('import "lib"\n\necho id a\n', examples);
    const [imported, echoed] = await doc.execAll();
    assert.ok(imported.ok, JSON.stringify(imported));
    assert.ok(echoed.ok);
    assert.match(echoed.output, /★\s*:\s*A/);
    // Retracting past the import removes what it brought into scope.
    await doc.narya.undoTo(imported.instantBefore);
    const gone = await doc.narya.command("echo id a");
    assert.equal(gone.ok, false);
    assert.match(gone.diagnostics[0].message, /unbound variable: id/);
    // Replaying brings it back.
    const again = await doc.exec(doc.position(0));
    assert.ok(!again.eof && !("parseError" in again) && again.ok, JSON.stringify(again));
    const back = await doc.narya.command("echo id a");
    assert.equal(back.ok, true);
  } finally {
    fs.rmSync(path.join(examples, "lib.nyo"), { force: true });
  }
});

withServer("a command's range excludes the comments around it", async (lsp) => {
  const doc = await lsp.open("axiom A : Type ` after it\n\n{` before the next `}\naxiom b : A\n");
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.map((r) => doc.slice(r.range)),
    ["axiom A : Type", "axiom b : A"],
  );
});

withServer("a command with several errors reports each at its own position, also as diagnostics", async (lsp) => {
  const doc = await lsp.open(
    "axiom A : Type\naxiom B : Type\naxiom a : A\ndef prod (X Y : Type) : Type ≔ sig (fst : X, snd : Y)\ndef bad : prod B B ≔ (a, a)\n",
  );
  const steps = await doc.execAll(true);
  assert.deepEqual(
    steps.map((r) => r.ok),
    [true, true, true, true, false],
  );
  const bad = steps[4];
  assert.equal(doc.slice(bad.range), "def bad : prod B B ≔ (a, a)");
  // Both components of the tuple are wrong, and Narya reports both.
  const errors = bad.diagnostics.filter((d) => d.severity === "error");
  assert.deepEqual(
    errors.map((d) => d.code),
    ["E0401", "E0401"],
  );
  assert.deepEqual(
    errors.map((d) => doc.slice(d.range!)),
    ["a", "a"],
  );
  assert.notDeepEqual(errors[0].range, errors[1].range);
  // Narya's own bookkeeping errors ("silent error: fatalization") are not messages for the user.
  assert.ok(
    bad.diagnostics.every((d) => !d.message.startsWith("silent error")),
    JSON.stringify(bad.diagnostics),
  );
  assert.equal(bad.instantBefore, bad.instantAfter);
  assert.deepEqual(lsp.stderr, []);

  // The same errors are the document's diagnostics, until the document changes.
  const published = await doc.diagnostics();
  assert.deepEqual(
    published.map((d) => [d.code, d.severity, d.source, doc.slice(d.range)]),
    [
      ["E0401", 1, "narya", "a"],
      ["E0401", 1, "narya", "a"],
    ],
  );
  await doc.edit(doc.text.length, doc.text.length, "\n");
  assert.deepEqual(await doc.diagnostics(), []);
});

withServer("the diagnostics of a failed command are cleared by the next request", async (lsp) => {
  const doc = await lsp.open("axiom A : Type\ndef bad : A ≔ A\n");
  const [, bad] = await doc.execAll(true);
  assert.equal(bad.ok, false);
  assert.equal((await doc.diagnostics()).length, 1);
  await doc.narya.goals();
  assert.deepEqual(await doc.diagnostics(), []);
});

withServer("the fibrancy fields of identity types exist, since the worker installs HOTT", async (lsp) => {
  const doc = await lsp.open("");
  for (const text of ["axiom B : Type", "axiom b : B"]) {
    const r = await doc.narya.command(text);
    assert.equal(r.ok, true, JSON.stringify(r.diagnostics));
  }
  const transported = await doc.narya.command("echo refl B .trr b");
  assert.equal(transported.ok, true, JSON.stringify(transported.diagnostics));
  assert.match(transported.output, /:\s*B/);
});

withServer("an option command fixes the type theory, until the session is restarted", async (lsp) => {
  const text = "option parametric p (rel, Br) ≔ 2\n\naxiom B : Type\n\naxiom b : B\n\necho rel b\n";
  const doc = await lsp.open(text);
  const all = async () => (await doc.execAll()).map((r) => r.ok);
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.map((r) => r.ok),
    [true, true, true, true],
    JSON.stringify(steps.map((r) => r.diagnostics)),
  );
  assert.match(steps[3].output, /Br B b b/);
  // The command makes no instant, and undoing does not take it back, so it cannot be run again.
  assert.equal(steps[0].instantAfter, steps[0].instantBefore);
  await doc.narya.undoTo(steps[0].instantBefore);
  const again = await doc.exec(doc.position(0));
  assert.ok(!again.eof && !("parseError" in again) && !again.ok);
  assert.equal(again.diagnostics[0].code, "E2323");
  // That is why the client restarts the session then.
  await doc.narya.restart();
  assert.deepEqual(await all(), [true, true, true, true]);
  // Another document has a type theory of its own: HOTT alone.
  const other = await lsp.open(text.slice(text.indexOf("axiom")));
  assert.deepEqual(
    (await other.execAll()).map((r) => r.ok),
    [true, true, false],
  );
});

withServer("a type theory that Narya has not precompiled is worked out by the server itself", async (lsp) => {
  const doc = await lsp.open("option parametric q (qrel, Qr) ≔ 3 and parametric r ≔ 1\n\naxiom B : Type\n\naxiom b : B\n\necho qrel b\n");
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.map((r) => r.ok),
    [true, true, true, true],
    JSON.stringify(steps.map((r) => r.diagnostics)),
  );
});

// ---- where parse errors are shown ----

// The command being placed comes after a processed command and a comment.
const prefix = "axiom x : Type\n\n` a comment\n";

/** Process [prefix], then the command after it, which must fail to parse. */
async function parseError(lsp: Lsp, rest: string) {
  const doc = await lsp.open(prefix + rest);
  const first = await doc.exec(doc.position(0));
  assert.ok(!first.eof && !("parseError" in first) && first.ok);
  const r = await doc.exec(first.range.end);
  assert.ok(!r.eof && "parseError" in r, JSON.stringify(r));
  assert.deepEqual(r.start, doc.position(prefix.length));
  const e = r.parseError;
  return { doc, error: e, marked: doc.slice(e.range!), stopped: e.related && doc.slice(e.related.range) };
}

withServer("an unexpected token inside the command is marked itself", async (lsp) => {
  const { marked, stopped, error } = await parseError(lsp, "echo x ) y\n");
  assert.deepEqual({ marked, stopped }, { marked: ")", stopped: undefined });
  assert.equal(error.message, "parse error: invalid syntax");
});

withServer("a command cut short by the next command is marked, not the next command", async (lsp) => {
  const { doc, marked, stopped, error } = await parseError(lsp, "echo f (x ` unclosed\n\n` about y\naxiom y : Type\n");
  assert.deepEqual({ marked, stopped }, { marked: "echo f (x", stopped: "axiom" });
  assert.match(error.message, /This command is incomplete: the parser reached "axiom" on line 7 before it was finished\./);
  // The diagnostic says where the parser stopped, as related information.
  const [d] = await doc.diagnostics();
  assert.equal(doc.slice(d.range), "echo f (x");
  assert.equal(d.code, "E0200");
  assert.deepEqual(
    d.relatedInformation?.map((i) => [sameUri(i.location.uri), doc.slice(i.location.range), i.message]),
    [[doc.uri, "axiom", "the parser stopped here"]],
  );
});

withServer("a command cut short by the end of the file is marked", async (lsp) => {
  const { marked, error } = await parseError(lsp, "echo f (f x\n\n{` a {` nested `} comment `}\n");
  assert.equal(marked, "echo f (f x");
  assert.match(error.message, /the parser reached the end of the file/);
});

withServer("an identifier that merely looks like a later command is left alone", async (lsp) => {
  const { marked, stopped } = await parseError(lsp, "echo x ) axiomatic\n");
  assert.deepEqual({ marked, stopped }, { marked: ")", stopped: undefined });
});

withServer("an unexpected token at the very start of the document is marked", async (lsp) => {
  const doc = await lsp.open("` a comment\n) echo x\n");
  const r = await doc.exec(doc.position(0));
  assert.ok(!r.eof && "parseError" in r, JSON.stringify(r));
  assert.equal(doc.slice(r.parseError.range!), ")");
  assert.deepEqual(r.start, doc.find(")"));
});

withServer("an ambiguity between two notations is marked where the parser found it", async (lsp) => {
  const doc = await lsp.open(
    "axiom N : Type\naxiom z : N\naxiom f : N → N → N\n\n" +
      'notation(0) m "+" n ≔ f m n\nnotation(0) m "+" n ≔ f n m\n\n` ambiguous\necho z + z\n\naxiom y : N\n',
  );
  let from = doc.position(0);
  for (let i = 0; i < 5; i++) {
    const r = await doc.exec(from);
    assert.ok(!r.eof && !("parseError" in r) && r.ok, JSON.stringify(r));
    from = r.range.end;
  }
  const r = await doc.exec(from);
  assert.ok(!r.eof && "parseError" in r, JSON.stringify(r));
  // Narya gives this error the location of the token at which it found the ambiguity (Narya #220);
  // before that it had none, and the first line of the command was marked.
  assert.equal(r.parseError.code, "E0201");
  assert.match(r.parseError.message, /potential ambiguity/);
  assert.deepEqual(r.parseError.range, { start: doc.find("+ z"), end: doc.position(doc.text.indexOf("+ z") + 1) });
  assert.equal(r.parseError.related, undefined);
  assert.deepEqual(r.start, doc.find("echo"));
});

withServer("comment delimiters inside a block comment are not mistaken for line comments", async (lsp) => {
  const { marked } = await parseError(lsp, "echo (x\n{` uses ` inside `}\n` and a line comment\n");
  assert.equal(marked, "echo (x");
});

// ---- imported files ----

/** Run [body] with a directory holding the given files. */
async function withFiles(files: Record<string, string>, body: (dir: string) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narya-lsp-test-"));
  try {
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
    await body(dir);
  } finally {
    // The worker of a document works in the document's directory, and Windows does not remove
    // the directory a running process is in.  There it is left for the system to clear.
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      if (process.platform !== "win32") throw e;
    }
  }
}

withServer("what an imported file reports is marked as being about that file", async (lsp) => {
  await withFiles({ "lib.ny": "def A : Type ≔ Type\n", "mid.ny": 'import "lib"\n\ndef B : Type ≔ A\n' }, async (dir) => {
    const doc = await lsp.open('import "mid"\n\ndef C : Type ≔ B\n', dir);
    const [imported, own] = await doc.execAll();
    // Everything the import reports comes from the files it loads, nested ones included.
    assert.deepEqual(
      imported.diagnostics.filter((d) => d.code === "I0000").map((d) => [d.message, d.file && path.basename(d.file)]),
      [
        ["constant A defined", "lib.ny"],
        ["constant B defined", "mid.ny"],
      ],
    );
    assert.ok(imported.diagnostics.every((d) => d.file !== null));
    assert.deepEqual(
      own.diagnostics.map((d) => [d.message, d.file]),
      [["constant C defined", null]],
    );
  });
});

withServer("an error in an imported file is shown on the import, not at its offsets in this document", async (lsp) => {
  await withFiles({ "bad.ny": "def A : Type ≔ Type\n\ndef B : Type ≔ )\n" }, async (dir) => {
    const doc = await lsp.open('` a long comment, so that the offsets in the other file fall inside it\nimport "bad"\n', dir);
    const [step] = await doc.execAll(true);
    assert.equal(step.ok, false);
    const error = step.diagnostics.find((d) => d.severity === "error")!;
    assert.equal(error.range, null);
    assert.equal(path.basename(error.file!), "bad.ny");
    assert.match(error.message, /^parse error: invalid syntax\n\(in .*bad\.ny, line 3\)$/);
    const [d] = await doc.diagnostics();
    assert.equal(doc.slice(d.range), 'import "bad"');
  });
});

withServer("a name's definition is found in an imported file, or as a command of the document", async (lsp) => {
  await withFiles({ "lib.ny": "` 𝔸 comes first\ndef 𝔸 : Type ≔ Type\n\ndef B : Type ≔ 𝔸\n" }, async (dir) => {
    const doc = await lsp.open('import "lib"\n\ndef C : Type ≔ B\n\necho C\n\ndef D : Type ≔ C\n', dir);
    const steps = await doc.execAll();
    // In the imported file: the place itself, in UTF-16 positions.
    const b = await doc.narya.definition("B");
    assert.equal(b.member, null);
    const [place] = b.places;
    assert.ok(b.places.length === 1 && "uri" in place, JSON.stringify(b));
    assert.equal(samePath(fileURLToPath(place.uri)), samePath(path.join(dir, "lib.ny")));
    const lib = fs.readFileSync(path.join(dir, "lib.ny"), "utf8");
    const at = positionConverter(lib);
    assert.equal(lib.slice(at.offsetAt(place.range.start), at.offsetAt(place.range.end)), "B");
    // In the document: the command that defined it, which the client can place.
    const instants = (i: number) => ({ instantBefore: steps[i].instantBefore, instantAfter: steps[i].instantAfter });
    assert.deepEqual(await doc.narya.definition("C"), { member: null, places: [instants(1)] });
    assert.deepEqual(await doc.narya.definition("D"), { member: null, places: [instants(3)] });
    // Not a name that Narya knows.
    assert.deepEqual(await doc.narya.definition("x"), { member: null, places: [] });
  });
});

withServer("a constructor or a field leads to every type in scope that has one of that name", async (lsp) => {
  await withFiles({ "lib.ny": "def ℕ : Type ≔ data [ zero. | suc. (n : ℕ) ]\n" }, async (dir) => {
    const text =
      'import "lib"\n\n' +
      "def List (A : Type) : Type ≔ data [ nil. | cons. (x : A) (xs : List A) ]\n\n" +
      "def Tree : Type ≔ data [ nil. | node. (l r : Tree) ]\n\n" +
      "def prod (A B : Type) : Type ≔ sig ( fst : A, snd : B )\n\n" +
      "def Stream (A : Type) : Type ≔ codata [ s .head : A | s .tail : Stream A ]\n\n" +
      "def two : ℕ ≔ suc. (suc. zero.)\n";
    const doc = await lsp.open(text, dir);
    const steps = await doc.execAll();
    const command = (i: number) => ({ instantBefore: steps[i].instantBefore, instantAfter: steps[i].instantAfter });
    // A constructor of a type from an imported file: the type's name there.
    const suc = await doc.narya.definition("suc.");
    assert.deepEqual(suc.member, { kind: "constructor", name: "suc" });
    assert.ok(suc.places.length === 1 && "uri" in suc.places[0], JSON.stringify(suc));
    assert.equal(path.basename(fileURLToPath(suc.places[0].uri)), "lib.ny");
    // A constructor that two types of the document have, in the order they were defined.
    const nil = await doc.narya.definition("nil.");
    assert.deepEqual(nil, { member: { kind: "constructor", name: "nil" }, places: [command(1), command(2)] });
    // Fields of a record and of a codatatype.
    assert.deepEqual(await doc.narya.definition(".snd"), { member: { kind: "field", name: "snd" }, places: [command(3)] });
    assert.deepEqual(await doc.narya.definition(".tail"), { member: { kind: "field", name: "tail" }, places: [command(4)] });
    // None of that name.
    assert.deepEqual(await doc.narya.definition("leaf."), { member: { kind: "constructor", name: "leaf" }, places: [] });
    assert.deepEqual(await doc.narya.definition(".nothing"), { member: { kind: "field", name: "nothing" }, places: [] });
  });
});

withServer("the type and the kind of the constants in scope can be asked for", async (lsp) => {
  const doc = await lsp.open(
    "def ℕ : Type ≔ data [ zero. | suc. (n : ℕ) ]\n\ndef prod (A B : Type) : Type ≔ sig ( fst : A, snd : B )\n\n" +
      "def f (A : Type) (x : A) : A → ℕ ≔ y ↦ 2\n\naxiom a : ℕ\n\nsection s ≔\n\ndef g : ℕ ≔ a\n\nend\n",
  );
  const steps = await doc.execAll();
  assert.equal(await doc.narya.typeOf("f"), "f\n  : (A : Type) (x : A) → A → ℕ");
  assert.equal(await doc.narya.typeOf("s.g"), "s.g\n  : ℕ");
  // Not a constant, and not something to put in a command.
  assert.equal(await doc.narya.typeOf("y"), null);
  assert.equal(await doc.narya.typeOf("zero."), null);
  assert.equal(await doc.narya.typeOf("a\necho a"), null);
  // Among Narya's own constants, such as those of the type theory in use.
  const symbols = await doc.narya.symbols();
  assert.deepEqual(
    ["ℕ", "prod", "f", "a", "s.g", "y"].map((name) => symbols[name]),
    ["data", "record", "function", "axiom", "function", undefined],
  );
  // Asking changes nothing.
  const again = await doc.exec(steps[steps.length - 1].range.end);
  assert.ok(again.eof);
  assert.deepEqual((await doc.narya.goals()).goals, []);
});

withServer("asking for a definition leaves the diagnostics of the last command", async (lsp) => {
  const doc = await lsp.open("def A : Type ≔ Type\n\ndef B : A ≔ nothing\n");
  await doc.execAll(true);
  assert.equal((await doc.diagnostics()).length, 1);
  await doc.narya.definition("A");
  assert.equal((await doc.diagnostics()).length, 1);
});

// ---- documents and workers ----

withServer("changes are applied incrementally, with positions in UTF-16 code units", async (lsp) => {
  const doc = await lsp.open("axiom 𝔸 : Type\n\naxiom a : 𝔸\n");
  // Insert a command between the two, after a character outside the Basic Multilingual Plane.
  const at = doc.text.indexOf("axiom a");
  await doc.edit(at, at, "def id : 𝔸 → 𝔸 ≔ x ↦ x\n\n");
  await doc.edit(doc.text.length, doc.text.length, "echo id a\n");
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.map((r) => doc.slice(r.range)),
    ["axiom 𝔸 : Type", "def id : 𝔸 → 𝔸 ≔ x ↦ x", "axiom a : 𝔸", "echo id a"],
  );
  assert.ok(steps.every((r) => r.ok));
  // A request about a version the server does not have is refused.
  await assert.rejects(doc.narya.exec(doc.position(0), doc.version + 1), ResponseError);
});

withServer("each document has its own Narya session", async (lsp) => {
  const one = await lsp.open("axiom A : Type\naxiom a : A\n");
  const two = await lsp.open("axiom B : Type\n");
  // Interleave them: each has its own instants, and its own names.
  const a1 = await one.exec(one.position(0));
  const b1 = await two.exec(two.position(0));
  assert.ok(!a1.eof && !("parseError" in a1) && !b1.eof && !("parseError" in b1));
  const a2 = await one.exec(a1.range.end);
  assert.ok(!a2.eof && !("parseError" in a2) && a2.ok);
  assert.equal(a1.instantBefore, b1.instantBefore);
  assert.equal((await two.narya.command("echo A")).ok, false);
  assert.equal((await one.narya.command("echo a")).ok, true);
  // Undoing one leaves the other alone.
  await one.narya.undoTo(a1.instantBefore);
  assert.equal((await one.narya.command("echo A")).ok, false);
  assert.equal((await two.narya.command("echo B")).ok, true);
  // Requests sent together are answered in order.
  const answers = await Promise.all([two.narya.command("axiom b : B"), two.narya.command("echo b"), one.narya.command("axiom A : Type")]);
  assert.deepEqual(
    answers.map((r) => r.ok),
    [true, true, true],
  );
});

withServer("restarting a document's session forgets what was processed, in that document only", async (lsp) => {
  const one = await lsp.open("axiom A : Type\n");
  const two = await lsp.open("axiom B : Type\n");
  const [a] = await one.execAll();
  await two.execAll();
  await one.narya.restart();
  assert.equal((await one.narya.command("echo A")).ok, false);
  assert.equal((await two.narya.command("echo B")).ok, true);
  // The new session starts from the same instant, and takes the document again.
  const [again] = await one.execAll();
  assert.equal(again.instantBefore, a.instantBefore);
  assert.equal(again.ok, true);
  assert.deepEqual(lsp.exited, []);
});

withServer("closing a document ends its session", async (lsp) => {
  const doc = await lsp.open("axiom A : Type\n");
  await doc.execAll();
  await lsp.conn.sendNotification("textDocument/didClose", { textDocument: { uri: doc.uri } });
  await assert.rejects(doc.narya.command("echo A"), ResponseError);
  assert.deepEqual(lsp.exited, []);
});

/** The process of the (only) worker of a server. */
/** The two tests below kill and stop a worker as Unix does. */
const noSignals = process.platform === "win32" ? "needs pgrep and Unix signals" : false;

function workerPid(lsp: Lsp): number {
  const pids = execFileSync("pgrep", ["-P", String(lsp.child.pid)], { encoding: "utf8" })
    .trim()
    .split("\n");
  assert.equal(pids.length, 1, `expected one worker, found ${pids}`);
  return Number(pids[0]);
}

withServer("a worker that dies is reported, and the next request starts a new one", async (lsp) => {
  const doc = await lsp.open("axiom A : Type\n");
  await doc.execAll();
  process.kill(workerPid(lsp), "SIGKILL");
  // The worker is noticed to be gone before, or while, it is asked something.
  await doc.narya.command("echo A").catch(() => undefined);
  await doc.diagnostics();
  assert.deepEqual(lsp.exited, [{ uri: doc.uri, code: null }]);
  // What was processed is lost with it.
  assert.equal((await doc.narya.command("echo A")).ok, false);
  const [again] = await doc.execAll();
  assert.equal(again.ok, true);
}, skip || noSignals);

withServer("a worker that is stuck can be restarted, and holds up no other document", async (lsp) => {
  const stuck = await lsp.open("axiom A : Type\n");
  const other = await lsp.open("axiom B : Type\n");
  await stuck.execAll();
  // A stopped process is as good as one that loops forever.
  process.kill(workerPid(lsp), "SIGSTOP");
  const pending = [stuck.narya.command("echo A"), stuck.narya.command("echo A")];
  const failed = Promise.all(pending.map((p) => assert.rejects(p, /restarted/)));
  // The other document starts its own worker and is served meanwhile.
  assert.equal((await other.execAll())[0].ok, true);
  await stuck.narya.restart();
  await failed;
  assert.equal((await stuck.execAll())[0].ok, true);
  // Restarting is asked for, so it is not reported as a worker that stopped on its own.
  await stuck.diagnostics();
  assert.deepEqual(lsp.exited, []);
}, skip || noSignals);

// ---- Narya's options ----

const progArgs = (...args: string[]) => `{\` -*- narya-prog-args: (${args.map((a) => `"${a}"`).join(" ")}) -*- \`}\n\n`;
// Bridge types are there only with a direction of parametricity that names them.
const needsDirection = "axiom B : Type\n\ndef bridges : Type ≔ (b : B) → Br B b b\n";

withServer("a file's narya-prog-args line sets the options of its worker, as in ProofGeneral", async (lsp) => {
  const plain = await lsp.open(needsDirection);
  assert.deepEqual(
    (await plain.execAll()).map((r) => [r.ok, r.diagnostics[0]?.code]),
    [
      [true, "I0001"],
      [false, "E0300"],
    ],
  );
  const doc = await lsp.open(progArgs("-proofgeneral", "-parametric", "-direction", "p,rel,Br") + needsDirection);
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.map((r) => r.ok),
    [true, true],
    JSON.stringify(steps.map((r) => r.diagnostics)),
  );
  // The direction is there beside that of HOTT.
  await doc.narya.command("axiom b : B");
  assert.equal((await doc.narya.command("echo rel b")).ok, true);
  assert.equal((await doc.narya.command("echo refl b")).ok, true);
});

withServer("the options are read again when the session is restarted", async (lsp) => {
  const doc = await lsp.open(needsDirection);
  assert.equal((await doc.execAll())[1].ok, false);
  await doc.edit(0, 0, progArgs("-proofgeneral", "-parametric", "-direction", "p,rel,Br"));
  // The worker that is running keeps the options it was started with.
  assert.equal((await doc.execAll())[1].ok, false);
  await doc.narya.restart();
  assert.deepEqual(
    (await doc.execAll()).map((r) => r.ok),
    [true, true],
  );
});

withServer("displayed type theory is available with -dtt", async (lsp) => {
  const doc = await lsp.open(progArgs("-proofgeneral", "-dtt") + "axiom A : Type\n\necho A⁽ᵈ⁾\n");
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.map((r) => r.ok),
    [true, true],
    JSON.stringify(steps.map((r) => r.diagnostics)),
  );
});

withServer("an option that is not supported, or not valid, is reported, not ignored", async (lsp) => {
  const doc = await lsp.open(progArgs("-proofgeneral", "-no-such-option") + "axiom A : Type\n");
  await assert.rejects(doc.exec(doc.position(0)), /the Narya option -no-such-option is not supported by narya-lsp/);
  // Once the line is fixed, a restart is enough.
  const at = doc.text.indexOf(' "-no-such-option"');
  await doc.edit(at, at + ' "-no-such-option"'.length, "");
  await doc.narya.restart();
  assert.equal((await doc.execAll())[0].ok, true);
  assert.deepEqual(lsp.exited, []);
  // Narya's own checks on combinations of options are made too.
  const invalid = await lsp.open(progArgs("-proofgeneral", "-discrete-coreflector") + "axiom A : Type\n");
  await assert.rejects(invalid.exec(invalid.position(0)), /the discrete coreflector mode theory requires 'option parametric'/);
  const nameless = await lsp.open(progArgs("-proofgeneral", "-parametric") + "axiom A : Type\n");
  await assert.rejects(nameless.exec(nameless.position(0)), /-parametric requires -direction/);
});

withServer("the options for how Narya displays terms are taken too", async (lsp) => {
  const text = "axiom A : Type\n\ndef f : A → A ≔ x ↦ x\n";
  const reformatted = async (...args: string[]) => {
    const doc = await lsp.open(progArgs("-proofgeneral", ...args) + text);
    const steps = await doc.execAll();
    assert.deepEqual(
      steps.map((r) => r.ok),
      [true, true],
      JSON.stringify(steps.map((r) => r.diagnostics)),
    );
    return steps[1].reformatted;
  };
  assert.equal(await reformatted("-ascii"), "def f : A -> A := x |-> x");
  // The others change nothing in this text, but are accepted, -hott although it is deprecated.
  const unicode = "def f : A → A ≔ x ↦ x";
  assert.equal(await reformatted("-unicode", "-show-implicits", "-hide-notations", "-show-unique-keys", "-show-modes"), unicode);
  assert.equal(await reformatted("-display-size", "∞", "-variables", "a,b", "-source-only", "-verbose", "-hott"), unicode);
  // Narya checks their values, some of them only as it starts.
  const rejected = async (pattern: RegExp, ...args: string[]) => {
    const doc = await lsp.open(progArgs("-proofgeneral", ...args) + text);
    await assert.rejects(doc.exec(doc.position(0)), pattern);
  };
  await rejected(/invalid display size: 0/, "-display-size", "0");
  await rejected(/-variables needs an argument/, "-variables");
  await rejected(/Narya does not accept them/, "-variables", "a b");
  await rejected(/-discreteness has been removed/, "-discreteness");
  assert.deepEqual(lsp.exited, []);
});

withServer("the mode theories are available, with their modalities", async (lsp) => {
  const text = "def const (A :♭| Type) (a : A) : A ≔ a\n";
  const doc = await lsp.open(progArgs("-proofgeneral", "-parametric", "-direction", "p,rel,Br", "-discrete-coreflector") + text);
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.map((r) => r.ok),
    [true],
    JSON.stringify(steps.map((r) => r.diagnostics)),
  );
  // Without a mode theory there is no such modality.
  const plain = await lsp.open(text);
  const r = await plain.exec(plain.position(0));
  assert.ok(!r.eof && ("parseError" in r || !r.ok), JSON.stringify(r));
});

withServer("the term that split proposes solves the hole as it is", async (lsp) => {
  const doc = await lsp.open(fs.readFileSync(path.join(examples, "holes.ny"), "utf8"));
  const steps = await doc.execAll();
  const holeOf = (start: string) => steps.find((r) => doc.slice(r.range).startsWith(start))!.holes[0].number;
  // As the extension does: the proposed term, with the numbers of its holes taken off.
  const splitAndSolve = async (hole: number, on: string) => {
    const split = await doc.narya.command(`split ${hole} := ${on}`);
    assert.equal(split.ok, true, JSON.stringify(split.diagnostics));
    // The variables that Narya invents have plain names, since the term goes into the file.
    assert.doesNotMatch(split.reformatted, /[^\u0000-\uffff]/u);
    const proposed = split.reformatted.trim().replace(/⁇\d+/g, "");
    const solved = await doc.narya.command(`solve ${hole} 0 := ${proposed}`);
    assert.equal(solved.ok, true, `${proposed}: ${JSON.stringify(solved.diagnostics)}`);
    return solved;
  };
  // A match with a hole in each branch, a lambda, a tuple, and an empty match with no hole.
  assert.equal((await splitAndSolve(holeOf("def plus"), "m")).holes.length, 2);
  const lambda = await splitAndSolve(holeOf("def f "), "_");
  assert.equal(lambda.holes.length, 1);
  assert.match(lambda.reformatted, /^a b ↦ /);
  assert.equal((await splitAndSolve(holeOf("def nn"), "_")).holes.length, 2);
  assert.equal((await splitAndSolve(holeOf("def foo"), "y")).holes.length, 0);
});

withServer("the variables that Narya invents have plain names", async (lsp) => {
  const doc = await lsp.open("axiom A : Type\n\ndef f : A → A → A ≔ ?\n");
  await doc.execAll();
  const split = await doc.narya.command("split 0 := _");
  assert.equal(split.reformatted.trim(), "x y ↦ ?");
});

withServer("suggestions for a hole are terms that solve it, and trying them leaves no trace", async (lsp) => {
  const doc = await lsp.open(fs.readFileSync(path.join(examples, "holes.ny"), "utf8"));
  const steps = await doc.execAll();
  const holeOf = (start: string) => steps.find((r) => doc.slice(r.range).startsWith(start))!.holes[0].number;
  const before = (await doc.narya.goals()).goals;
  const terms = async (start: string) => (await doc.narya.suggest(holeOf(start))).map((s) => `${s.kind}: ${s.term}`);
  // The constructors of the goal's type, the variables of the context, and matches on them.
  assert.deepEqual(await terms("def plus"), [
    "constructor: zero.",
    "constructor: suc. ?",
    "context: n",
    "context: m",
    "match: match n [ zero. ↦ ? | suc. n′ ↦ ? ]",
    "match: match m [ zero. ↦ ? | suc. n′ ↦ ? ]",
  ]);
  // What the goal's type calls for.
  assert.deepEqual(await terms("def f "), ["intro: a b ↦ ?"]);
  assert.deepEqual(await terms("def nn"), ["intro: (fst ≔ ?, snd ≔ ?)"]);
  // An identity type: reflexivity of a side, when the sides compute to the same thing.
  assert.deepEqual(await terms("def mme"), ["intro: (fst ≔ ?, snd ≔ ?)", "refl: refl mm"]);
  assert.deepEqual(await terms("def g0"), ["refl: refl (g 0)"]);
  // Nothing was solved, and the holes of the terms tried used up no numbers.
  assert.deepEqual((await doc.narya.goals()).goals, before);
  const solved = await doc.narya.command(`solve ${holeOf("def plus")} 0 := match m [ zero. ↦ ? | suc. k ↦ ? ]`);
  const count = steps.flatMap((r) => r.holes).length;
  assert.deepEqual(
    solved.holes.map((h) => h.number),
    [count, count + 1],
  );
  // In the zero. branch m is zero.: it is not offered any more, nor is matching on it.
  const inBranch = (await doc.narya.suggest(count)).map((s) => `${s.kind}: ${s.term}`);
  assert.deepEqual(
    inBranch.filter((s) => s.startsWith("context: ")),
    ["context: n"],
  );
  assert.deepEqual(
    inBranch.filter((s) => s.startsWith("match: ")),
    ["match: match n [ zero. ↦ ? | suc. n′ ↦ ? ]"],
  );
  // The same for a variable of higher dimension, whose faces have values.
  const ge = holeOf("def ge");
  const cube = await doc.narya.command(`solve ${ge} 0 := x ⤇ match x [ zero. ⤇ ? | suc. n ⤇ ? ]`);
  assert.equal(cube.ok, true, JSON.stringify(cube.diagnostics));
  // So x is not offered there; what is left is what the goal, Id ℕ (g 0) (g 0), calls for.
  assert.deepEqual(await doc.narya.suggest(cube.holes[0].number), [{ kind: "refl", term: "refl (g 0)" }]);
});

withServer("a command that fails can be kept as failed, so that the rest of the file is processed", async (lsp) => {
  const doc = await lsp.open(
    [
      "axiom A : Type",
      "axiom a : A",
      "def bad : A ≔ A",
      "def uses : A ≔ bad",
      "def fine : A ≔ a",
      "def worse : A ≔ fine fine",
      "def hole : A ≔ ?",
      "def unknown : A ≔ nothing",
      "def later : A ≔ uses",
      "def last : A ≔ fine",
      "def untyped : nothing ≔ a",
      "def depends : A ≔ untyped",
    ].join("\n"),
  );
  // Process the whole file, as the extension does.
  const steps: ExecCommand[] = [];
  let from: Position = { line: 0, character: 0 };
  for (;;) {
    const r = await doc.exec(from, true);
    if (r.eof) break;
    assert.ok(!("parseError" in r));
    steps.push(r);
    from = r.range.end;
  }
  const errors = (r: ExecCommand) => r.diagnostics.filter((d) => d.severity === "error").length;
  assert.deepEqual(
    steps.map((r) => r.ok),
    [true, true, false, true, true, false, true, false, true, true, false, false],
  );
  // Every command is processed, the failed ones too: time passes at each.
  assert.ok(steps.every((r) => r.instantAfter !== r.instantBefore));
  // What a failed command defines still has its type, so a command that uses it is not an error
  // of its own, as when Narya loads the file.  When it has no type, the command that uses it
  // fails, but reports nothing: what it depends on was reported.
  assert.deepEqual(steps.map(errors), [0, 0, 1, 0, 0, 1, 0, 1, 0, 0, 1, 0]);
  assert.deepEqual(steps[11].diagnostics, []);
  // The hole of a command that is fine is open, and the errors are left to the client.
  assert.deepEqual(steps[6].holes.length, 1);
  assert.deepEqual((await doc.narya.goals()).goals.length, 1);
  assert.deepEqual(await doc.diagnostics(), []);
  // A failed definition is in scope, and is found where it was written.
  const where = await doc.narya.definition("bad");
  assert.deepEqual(where.places, [{ instantBefore: steps[2].instantBefore, instantAfter: steps[2].instantAfter }]);
  // Undoing a failed command takes its definition away again; fixed, the file is fine from there on.
  await doc.narya.undoTo(steps[2].instantBefore);
  assert.deepEqual((await doc.narya.definition("bad")).places, []);
  const at = doc.text.indexOf("≔ A\n") + 2;
  await doc.edit(at, at + 1, "a");
  const again: boolean[] = [];
  from = steps[1].range.end;
  for (;;) {
    const r = await doc.exec(from, true);
    if (r.eof) break;
    assert.ok(!("parseError" in r));
    again.push(r.ok);
    from = r.range.end;
  }
  assert.deepEqual(again, [true, true, true, false, true, false, true, true, false, false]);
  // Without asking for it, a command that fails is undone, and its errors are published.
  await doc.narya.undoTo(steps[2].instantBefore);
  await doc.edit(at, at + 1, "A");
  const alone = await doc.exec(steps[1].range.end);
  assert.ok(!alone.eof && !("parseError" in alone) && !alone.ok);
  assert.equal(alone.instantAfter, alone.instantBefore);
  assert.equal((await doc.diagnostics()).length, 1);
});

withServer("the fields of what is in the context are suggested, and a search uses them", async (lsp) => {
  const doc = await lsp.open(
    [
      "def ℕ : Type ≔ data [ zero. | suc. (n : ℕ) ]",
      "def Σ (A : Type) (B : A → Type) : Type ≔ sig ( fst : A, snd : B fst )",
      "def Stream (A : Type) : Type ≔ codata [ s .head : A | s .tail : Stream A ]",
      "def pr (A : Type) (B : A → Type) (s : Σ A B) : A ≔ ?",
      "def hd (s : Stream ℕ) : ℕ ≔ ?",
      "def tl (n : ℕ) (s : Stream ℕ) : Stream ℕ ≔ ?",
      "def map (A B : Type) (f : A → B) (s : Stream A) : Stream B ≔ [ .head ↦ ? | .tail ↦ ? ]",
      "axiom ones : Stream ℕ",
      "def one : ℕ ≔ ?",
    ].join("\n"),
  );
  const steps = await doc.execAll();
  const holeOf = (start: string) => steps.find((r) => doc.slice(r.range).startsWith(start))!.holes[0].number;
  const before = (await doc.narya.goals()).goals;
  const fields = async (start: string) => (await doc.narya.suggest(holeOf(start))).filter((s) => s.kind === "field").map((s) => s.term);
  // Only the fields that the variable's type has, and of those the ones that fit the goal.
  assert.deepEqual(await fields("def pr"), ["s .fst"]);
  // A field of a field as well.
  assert.deepEqual(await fields("def hd"), ["s .head", "s .tail .head"]);
  assert.deepEqual(await fields("def tl"), ["s .tail", "s .tail .tail"]);
  // A search fills holes with fields, and looks at the fields of the constants.
  const found = async (hole: number) => (await doc.narya.search(hole, 60)).map((s) => `${s.kind}: ${s.term}`);
  assert.deepEqual(await found(holeOf("def map")), ["complete: f (s .head)", "partial: f ?"]);
  assert.ok((await found(holeOf("def one"))).includes("complete: ones .head"));
  assert.deepEqual((await doc.narya.goals()).goals, before);
  const solved = await doc.narya.command(`solve ${holeOf("def hd")} 0 := s .tail .head`);
  assert.equal(solved.ok, true, JSON.stringify(solved.diagnostics));
});

withServer("a variable that a pattern gives its own name again is suggested under it", async (lsp) => {
  const doc = await lsp.open(
    [
      "def ℕ : Type ≔ data [ zero. | suc. (_ : ℕ) ]",
      "axiom B : Type",
      // The goal shows m′ : ℕ (not in scope) and m ≔ m′ : ℕ.
      "def same (n m : ℕ) : ℕ ≔ match n, m [ zero., k ↦ zero. | suc. n, m ↦ ? ]",
      "def single (n : ℕ) (b : B) : B ≔ match n, b [ zero., b ↦ b | suc. n, b ↦ ? ]",
      // A second name for a variable that still has its own is not suggested beside it.
      "def other (n m : ℕ) : ℕ ≔ match n, m [ zero., k ↦ ? | suc. n, m ↦ zero. ]",
      "def twice (n : ℕ) : ℕ ≔ let n : ℕ ≔ n in let k : ℕ ≔ n in ?",
      // Nor is one with a value of another kind.
      "def value (n : ℕ) : ℕ ≔ let n : ℕ ≔ suc. n in ?",
    ].join("\n\n"),
  );
  const steps = await doc.execAll();
  assert.ok(steps.every((r) => r.ok), JSON.stringify(steps.map((r) => r.diagnostics)));
  const holeOf = (start: string) => steps.find((r) => doc.slice(r.range).startsWith(start))!.holes[0].number;
  const terms = async (start: string, kind: string) =>
    (await doc.narya.suggest(holeOf(start))).filter((s) => s.kind === kind).map((s) => s.term);
  assert.deepEqual((await terms("def same", "context")).sort(), ["m", "n"]);
  assert.deepEqual(await terms("def single", "context"), ["b"]);
  assert.deepEqual(await terms("def other", "context"), ["m"]);
  assert.deepEqual(await terms("def twice", "context"), ["n"]);
  assert.deepEqual(await terms("def value", "context"), []);
  // What is suggested solves the hole, the match on m too.
  const match = (await terms("def same", "match")).find((t) => t.startsWith("match m "));
  assert.ok(match);
  const solved = await doc.narya.command(`solve ${holeOf("def same")} 0 := ${match}`);
  assert.ok(solved.ok, JSON.stringify(solved.diagnostics));
});

withServer("recursive and corecursive calls on something smaller are suggested", async (lsp) => {
  const doc = await lsp.open(
    [
      "def ℕ : Type ≔ data [ zero. | suc. (n : ℕ) ]",
      "def Stream (A : Type) : Type ≔ codata [ s .head : A | s .tail : Stream A ]",
      "def Vec (A : Type) : ℕ → Type ≔ data [ nil. : Vec A zero. | cons. : (n : ℕ) → A → Vec A n → Vec A (suc. n) ]",
      "def Tree : Type ≔ data [ leaf. | node. (l : Tree) (r : Tree) ]",
      "def plus (m n : ℕ) : ℕ ≔ match n [ zero. ↦ m | suc. k ↦ ? ]",
      "def shadow (m n : ℕ) : ℕ ≔ match n [ zero. ↦ m | suc. n ↦ ? ]",
      "def lambda : ℕ → ℕ → ℕ ≔ m n ↦ match n [ zero. ↦ m | suc. k ↦ suc. ? ]",
      "def size (t : Tree) : ℕ ≔ match t [ leaf. ↦ zero. | node. l r ↦ ? ]",
      "def vlen (A : Type) (n : ℕ) (v : Vec A n) : ℕ ≔ match v [ nil. ↦ zero. | cons. k x xs ↦ ? ]",
      "def map (A B : Type) (f : A → B) (s : Stream A) : Stream B ≔ [ .head ↦ ? | .tail ↦ ? ]",
      "def unguarded (A : Type) (s : Stream A) : Stream A ≔ ?",
      "def before (m n : ℕ) : ℕ ≔ ?",
      "def even (n : ℕ) : Type ≔ match n [ zero. ↦ ℕ | suc. k ↦ ? ]",
      "and odd (n : ℕ) : Type ≔ match n [ zero. ↦ ℕ | suc. k ↦ ℕ ]",
      "def ∞eta (A : Type) (s : Stream A) : Stream A ≔ [ .head ↦ s .head | .tail ↦ ∞eta A (s .tail) ]",
      "def bisim (A : Type) (s : Stream A) : Id (Stream A) s (∞eta A s) ≔ [ .head ⤇ refl (s .head) | .tail ⤇ ? ]",
      "def first (n m : ℕ) : ℕ ≔ match n [ zero. ↦ m | suc. k ↦ ? ]",
      "def again (n m : ℕ) : ℕ ≔ match n, m [ zero., k ↦ k | suc. n, m ↦ ? ]",
      "def nested (n m : ℕ) : ℕ ≔ match n [ zero. ↦ m | suc. k ↦ match m [ zero. ↦ k | suc. k ↦ ? ] ]",
      "def later (n m : ℕ) : ℕ → ℕ ≔ match n, m [ zero., k ↦ x ↦ x | suc. n, m ↦ x ↦ ? ]",
    ].join("\n"),
  );
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.filter((r) => !r.ok),
    [],
  );
  const holesOf = (start: string) => steps.find((r) => doc.slice(r.range).startsWith(start))!.holes.map((h) => h.number);
  const calls = async (hole: number) => (await doc.narya.suggest(hole)).filter((s) => s.kind === "recursive").map((s) => s.term);
  const of = async (start: string) => calls(holesOf(start)[0]);
  // On the variable that the match bound, whether it has a name of its own or that of the argument.
  assert.deepEqual(await of("def plus"), ["plus m k"]);
  assert.deepEqual(await of("def shadow"), ["shadow m n"]);
  assert.deepEqual(await of("def lambda"), ["lambda m k"]);
  assert.deepEqual(await of("def size"), ["size l", "size r"]);
  // An index changes along with the argument.
  assert.deepEqual(await of("def vlen"), ["vlen A k xs"]);
  // A corecursive call, on a field of an argument: only in the branch whose type it fits, and
  // only inside a copattern match.
  const [head, tail] = holesOf("def map");
  assert.deepEqual(await calls(head), []);
  assert.deepEqual(await calls(tail), ["map A B f (s .tail)"]);
  assert.deepEqual(await of("def unguarded"), []);
  // Nothing is smaller before a match.
  assert.deepEqual(await of("def before"), []);
  // The other constant of a mutual definition as well.
  assert.deepEqual(await of("def even"), ["even k", "odd k"]);
  assert.deepEqual(await of("def bisim"), ["bisim A (s .tail)"]);
  // The arguments are in the order of the definition, although the goal shows n after m, also
  // where the pattern gives the arguments their own names again, and with one more bound later.
  assert.deepEqual(await of("def first"), ["first k m"]);
  assert.deepEqual(await of("def again"), ["again n m"]);
  assert.deepEqual(await of("def later"), ["later n m x"]);
  // The first k is shadowed by the second, so only m has something smaller that can be written.
  assert.deepEqual(await of("def nested"), ["nested n k"]);
  const solved = await doc.narya.command(`solve ${tail} 0 := map A B f (s .tail)`);
  assert.equal(solved.ok, true, JSON.stringify(solved.diagnostics));
});

withServer("the arguments of a recursive call are those that the definition has at the hole", async (lsp) => {
  const doc = await lsp.open(
    [
      "def ℕ : Type ≔ data [ zero. | suc. (n : ℕ) ]",
      // Patterns that name an argument again (x), and an argument that comes after them (p).
      "def renamed (n m : ℕ) : ℕ → ℕ ≔ match n, m [ x, zero. ↦ p ↦ p | x, suc. y ↦ p ↦ ? ]",
      // An argument that has lost its name is written as what it is.
      "def ack (m n : ℕ) : ℕ ≔ match m, n [ zero., n ↦ suc. n | suc. m, zero. ↦ m | suc. m, suc. n ↦ ? ]",
      // Everything inside the constructor is smaller.
      "def fib (n : ℕ) : ℕ ≔ match n [ zero. ↦ zero. | suc. zero. ↦ n | suc. (suc. k) ↦ ? ]",
      // Other variables, bound before the match or by the way, are not arguments.
      "def local (n m : ℕ) : ℕ ≔ let z : ℕ ≔ zero. in match m [ zero. ↦ n | suc. k ↦ suc. ? ]",
      // A match inside a term, which is not a part of the definition's case tree.
      "def inside (n m : ℕ) : ℕ ≔ suc. (match m [ zero. ↦ n | suc. k ↦ suc. ? ])",
      "def bound (n m : ℕ) : ℕ ≔ let z : ℕ ≔ match m [ zero. ↦ n | suc. k ↦ ? ] in z",
      // Two arguments with the same value.
      "def equal (a b c : ℕ) : ℕ ≔ match a, b, c [ zero., zero., suc. k ↦ ? | zero., zero., zero. ↦ a | zero., suc. b, c ↦ b | suc. a, b, c ↦ a ]",
    ].join("\n"),
  );
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.filter((r) => !r.ok),
    [],
  );
  const holeOf = (start: string) => steps.find((r) => doc.slice(r.range).startsWith(start))!.holes[0].number;
  const calls = async (hole: number) => (await doc.narya.suggest(hole)).filter((s) => s.kind === "recursive").map((s) => s.term);
  const of = async (start: string) => calls(holeOf(start));
  assert.deepEqual(await of("def renamed"), ["renamed n y p"]);
  assert.deepEqual((await of("def ack")).sort(), ["ack (suc. m) n", "ack m (suc. n)", "ack m n"]);
  assert.deepEqual((await of("def fib")).sort(), ["fib (suc. k)", "fib k"]);
  assert.deepEqual(await of("def local"), ["local n k"]);
  assert.deepEqual(await of("def inside"), ["inside n k"]);
  assert.deepEqual(await of("def bound"), ["bound n k"]);
  assert.deepEqual(await of("def equal"), ["equal a b k"]);
  // A hole in the solution of one, inside a term and in a match there.
  const solved = await doc.narya.command(`solve ${holeOf("def local")} 0 := suc. ?`);
  assert.ok(solved.ok, JSON.stringify(solved.diagnostics));
  assert.deepEqual(await calls(solved.holes[0].number), ["local n k"]);
  const split = await doc.narya.command(`solve ${solved.holes[0].number} 0 := match n [ zero. ↦ k | suc. j ↦ ? ]`);
  assert.ok(split.ok, JSON.stringify(split.diagnostics));
  assert.deepEqual((await calls(split.holes[0].number)).sort(), ["local j k", "local j m", "local n k"]);
});

withServer("a search is directed by types, without missing what only computing shows", async (lsp) => {
  const doc = await lsp.open(
    [
      "def ℕ : Type ≔ data [ zero. | suc. (n : ℕ) ]",
      "def Stream (A : Type) : Type ≔ codata [ s .head : A | s .tail : Stream A ]",
      "axiom a : ℕ",
      "axiom b : ℕ",
      "axiom ones : Stream ℕ",
      "axiom twice : ℕ → ℕ",
      "def T : Type ≔ ℕ",
      "axiom t : T",
      "axiom q : Id ℕ a b",
      "def poly (A : Type) (x : A) : A ≔ x",
      "def type : Type ≔ ?",
      "def number : ℕ ≔ ?",
      "def alias : T ≔ ?",
      "def stream : Stream ℕ ≔ ?",
      "def path : Id ℕ a b ≔ ?",
      "def local (B : Type) (y : B) : B ≔ ?",
      "def bound : ℕ ≔ let U : Type ≔ ℕ in ((? : U) : ℕ)",
      "def looping (n : ℕ) : ℕ ≔ let k : ℕ ≔ suc. n in ?",
    ].join("\n"),
  );
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.filter((r) => !r.ok),
    [],
  );
  const holeOf = (start: string) => steps.find((r) => doc.slice(r.range).startsWith(start))!.holes[0].number;
  const found = async (start: string) => (await doc.narya.search(holeOf(start), 60)).map((s) => `${s.kind}: ${s.term}`);
  const complete = async (start: string) => (await found(start)).filter((s) => s.startsWith("complete: ")).map((s) => s.slice(10));
  // Only what returns a type, and none of the constants that Narya defines for itself.
  assert.deepEqual(await found("def type"), ["complete: T", "complete: ℕ", "complete: Stream T", "partial: Stream ?"]);
  // A constant whose type is ℕ only after computing (t : T) is still found, and so is one for a
  // goal that is ℕ only after computing.
  const numbers = await complete("def number");
  for (const term of ["a", "b", "t", "twice a", "ones .head"]) assert.ok(numbers.includes(term), `${term} in ${numbers}`);
  assert.ok(!numbers.includes("ones"));
  assert.deepEqual((await complete("def alias")).slice(0, 3), ["a", "b", "t"]);
  // Nothing that returns a number is tried for a stream.
  assert.deepEqual(await complete("def stream"), ["ones", "ones .tail"]);
  assert.deepEqual(await complete("def path"), ["q"]);
  // A goal that is a variable: only what returns a type of its own choosing.  With holes it
  // does not fit, since a hole is not found out by unification.
  assert.deepEqual(await found("def local"), ["complete: poly B y"]);
  // A type bound by let is the type it stands for.
  assert.ok((await complete("def bound")).includes("a"));
  // A variable bound by let was not matched on: n is not smaller than k.
  assert.deepEqual(
    (await doc.narya.suggest(holeOf("def looping"))).filter((s) => s.kind === "recursive"),
    [],
  );
});

withServer("a search finds terms built from the constants in scope, complete or with holes", async (lsp) => {
  const doc = await lsp.open(fs.readFileSync(path.join(examples, "holes.ny"), "utf8"));
  const steps = await doc.execAll();
  const holeOf = (start: string) => steps.find((r) => doc.slice(r.range).startsWith(start))!.holes[0].number;
  const before = (await doc.narya.goals()).goals;
  // With time to spare, so that what is found does not depend on how fast the machine is.
  const found = async (start: string) => (await doc.narya.search(holeOf(start), 60)).map((s) => `${s.kind}: ${s.term}`);
  // p ? does not check against P 1, since a hole is not found out by unification: the search
  // gets to p 1 by trying complete arguments.  The constant being defined is only a recursive call.
  assert.deepEqual(await found("def absurd"), ["complete: h (p (suc. zero.))", "partial: absurd ?", "partial: h ?"]);
  // Constants defined after the hole are not in scope in it.
  assert.deepEqual(await found("def plus"), ["partial: plus ? ?"]);
  assert.deepEqual(await found("def nn"), []);
  assert.deepEqual((await doc.narya.goals()).goals, before);
  // What it finds does solve the hole.
  const solved = await doc.narya.command(`solve ${holeOf("def absurd")} 0 := h (p (suc. zero.))`);
  assert.equal(solved.ok, true, JSON.stringify(solved.diagnostics));
});

// The `narya` executable, when there is one on the PATH, to compare the server with.
const narya = (() => {
  try {
    execFileSync("narya", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

test(
  "processing a file gives the errors that narya gives when it loads the file",
  { skip: skip || (narya ? false : "no narya executable on the PATH") },
  async () => {
    const lsp = new Lsp();
    await lsp.initialize();
    {
      // In a copy, so that compiling an imported file leaves nothing behind.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "narya-lsp-batch-"));
      try {
        fs.cpSync(examples, dir, { recursive: true });
        // Besides the examples, a file where commands use what failed, with a parse error on the way.
        fs.writeFileSync(
          path.join(dir, "failures.ny"),
          [
            "axiom A : Type",
            "axiom a : A",
            "def bad : A ≔ A",
            "def uses : A ≔ bad",
            "def worse : A ≔ a a",
            "def unknown : A ≔ nothing",
            "def later : A ≔ uses",
            "def untyped : nothing ≔ a",
            "def depends : A ≔ untyped",
            "section S ≔",
            "  def inner : A ≔ worse",
            "  def wrong : A ≔ Type",
            "end",
            "def outer : A ≔ S.wrong",
            "def pair : A ≔ (a, nothing",
            "def more : A ≔ A",
            "def after : A ≔ a",
          ].join("\n"),
        );
        const files = fs
          .readdirSync(dir)
          .filter((f) => f.endsWith(".ny"))
          .sort();
        assert.ok(files.length >= 16, `only ${files.length} examples`);
        let errors = 0;
        for (const file of files) {
          const text = fs.readFileSync(path.join(dir, file), "utf8");
          // The options of a file are on its first line, as for ProofGeneral.
          const line = /narya-prog-args:\s*\((.*?)\)/.exec(text.split("\n")[0])?.[1] ?? "";
          const options = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]).filter((o) => o !== "-proofgeneral");

          // Each error of narya as its code and the line it is on.  E3002 says that the file has open
          // holes, which only loading a file complains of.
          const out = execFileSync("sh", ["-c", 'narya -no-reformat -source-only -no-write-compiled "$@" 2>&1 || true', "sh", ...options, file], {
            cwd: dir,
            encoding: "utf8",
            maxBuffer: 1 << 26,
          });
          const expected: string[] = [];
          for (const block of out.split(/^ ￫ /m).slice(1)) {
            const code = /^error\[(E\d+)\]/.exec(block)?.[1];
            if (code === undefined || code === "E3002") continue;
            // A parse error is compared without its line: the server marks an incomplete command
            // itself, and narya the token after it.
            expected.push(code.startsWith("E02") ? `${code} parse` : `${code} line ${/^ *(\d+) \| /m.exec(block)?.[1] ?? "?"}`);
          }

          const doc = await lsp.open(text, dir);
          const got: string[] = [];
          const at = (d: { code: string; range: Range | null }) => `${d.code} line ${d.range ? d.range.start.line + 1 : "?"}`;
          let from: Position = { line: 0, character: 0 };
          for (;;) {
            const r = await doc.exec(from, true);
            if (r.eof) break;
            if ("parseError" in r) {
              got.push(`${r.parseError.code} parse`);
              break;
            }
            got.push(...r.diagnostics.filter((d) => d.severity === "error" || d.severity === "bug").map(at));
            // A failed command that is not kept stops the file, which narya never does.
            assert.ok(r.ok || r.instantAfter !== r.instantBefore, `${file}: stopped at line ${r.range.start.line + 1}`);
            from = r.range.end;
          }
          assert.deepEqual(got, expected, file);
          if (file === "failures.ny") assert.equal(got.length, 6, got.join(", "));
          errors += got.length;
        }
        // The examples have errors of several kinds to compare.
        assert.ok(errors >= 12, `only ${errors} errors compared`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        await lsp.stop();
      }
    }
  },
);

withServer("the search matches on the variables of the context when nothing fits as it is", async (lsp) => {
  const doc = await lsp.open(
    [
      "def eq (A : Type) (a : A) : A → Type ≔ data [ rfl. : eq A a a ]",
      "def inv (A : Type) (a b : A) (p : eq A a b) : eq A b a ≔ match p [ rfl. ↦ rfl. ]",
      "def Box (A : Type) : Type ≔ data [ box. (_ : A) ]",
      "def Two (A B : Type) : Type ≔ data [ two. (_ : A) (_ : B) ]",
      "def over (A : Type) (F : A → Type) (x c : A) (e : eq A x c) (y : F x) (z : F c) : Type ≔ match e [ rfl. ↦ eq (F x) y z ]",
      "def inv_inv (A : Type) (a b : A) (p : eq A a b) : eq (eq A a b) (inv A b a (inv A a b p)) p ≔ ?",
      "def both (A B : Type) (a b : A) (c d : B) (p : eq A a b) (q : eq B c d) : eq (Two A B) (two. a c) (two. b d) ≔ ?",
      "def prop (A : Type) (F : A → Type) (x c : A) (e : eq A x c) (y : F x) (z : F c) (h : (u v : F c) → eq (F c) u v) : over A F x c e y z ≔ ?",
      "def unbox (A : Type) (b : Box A) : A ≔ ?",
      "def direct (A : Type) (a : A) (p : eq A a a) : A ≔ ?",
      "def back (A : Type) (F : A → Type) (x c : A) (e : eq A x c) (y : F x) (z : F c) (s : over A F x c e y z) : over A F c x (inv A x c e) z y ≔ ?",
      "def branch (A : Type) (F : A → Type) (x c : A) (e : eq A x c) (y : F x) (z : F c) (h : (u v : F c) → eq (F c) u v) : over A F x c e y z ≔ match e [ rfl. ↦ ? ]",
    ].join("\n"),
  );
  const steps = await doc.execAll();
  assert.deepEqual(
    steps.filter((r) => !r.ok),
    [],
  );
  const holeOf = (start: string) => steps.find((r) => doc.slice(r.range).startsWith(start))!.holes[0].number;
  const complete = async (start: string) => (await doc.narya.search(holeOf(start), 60)).filter((s) => s.kind === "complete").map((s) => s.term);
  // The branch is filled by a constructor of its goal.
  assert.deepEqual(await complete("def inv_inv"), ["match p [ rfl. ↦ rfl. ]"]);
  // One match does not do: a match inside another.
  assert.deepEqual(await complete("def both"), ["match p [ rfl. ↦ match q [ rfl. ↦ rfl. ] ]"]);
  // y is in F x and h is about F c: h y z has a type only in the branch.
  assert.deepEqual(await complete("def prop"), ["match e [ rfl. ↦ h y z ]"]);
  // A variable that the pattern binds.
  assert.deepEqual(await complete("def unbox"), ["match b [ box. x ↦ x ]"]);
  // A variable of the context fits as it is, and is among the suggestions: no match is tried.
  assert.deepEqual(await complete("def direct"), []);
  // Nothing of the context fills the branch: a definition applied to it, F c among its arguments.
  assert.deepEqual(await complete("def back"), ["match e [ rfl. ↦ inv (F c) y z s ]"]);
  // In the branch itself, the suggestions have h applied to the variables that make it fit: with
  // holes it does not, since the goal says what they are.
  const suggested = (await doc.narya.suggest(holeOf("def branch"))).map((s) => `${s.kind}: ${s.term}`);
  assert.ok(suggested.includes("context: h y z"), suggested.join(", "));
  // The search has it too, before it goes through the definitions in scope.
  assert.deepEqual((await complete("def branch"))[0], "h y z");
});
