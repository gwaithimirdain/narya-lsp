// ProofGeneral-style interaction for Narya: commands are processed one at a time with Ctrl+C
// Ctrl+N, the processed region is highlighted, the response goes to an info panel beside the
// editor, and holes can be solved in place.
//
// One language server process (server/bin/server.ml) serves every Narya document; it starts a
// worker process for each document that is being processed.  The language client keeps the server
// up to date with the documents' text and shows the diagnostics it publishes; the stepwise
// interaction goes through custom requests (protocol.ts).

import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { LanguageClient, State } from "vscode-languageclient/node";
import { DocumentServer } from "./client";
import { registerInputMethod } from "./input";
import { commandArgs } from "./links";
import { registerFeatures } from "./features";
import { InfoPanel, revealCommand, revealCommandStart, solveWithCommand } from "./panel";
import { Method, WorkerExited } from "./protocol";
import { Hole, Session } from "./session";

// The processed region is one block from the start of the file to the end of the last processed
// command, whole lines included, like ProofGeneral's locked region.
const processedDecoration = vscode.window.createTextEditorDecorationType({
  backgroundColor: new vscode.ThemeColor("narya.processedBackground"),
  overviewRulerColor: new vscode.ThemeColor("narya.processedBackground"),
  overviewRulerLane: vscode.OverviewRulerLane.Left,
  isWholeLine: true,
});

const holeDecoration = vscode.window.createTextEditorDecorationType({
  backgroundColor: new vscode.ThemeColor("narya.holeBackground"),
  borderRadius: "2px",
  after: {
    color: new vscode.ThemeColor("descriptionForeground"),
    margin: "0 0 0 1px",
    // The decoration API has no font size, but a text-decoration value passes through to CSS.
    textDecoration: "none; font-size: 0.7em; vertical-align: super",
  },
});

let extensionPath: string;
/** Whether the extension is run from the repository, not installed from a package. */
let development = false;
let panel: InfoPanel;
let log: vscode.OutputChannel;
let status: vscode.StatusBarItem;
const sessions = new Map<string, Session>();
/** The providers that depend on what has been processed, to be told when that changes. */
let features: { refresh: () => void } | undefined;
/** The errors of the processed commands, which stay for as long as the commands are processed. */
let errorMarks: vscode.DiagnosticCollection;
/** What the semantic colours were last computed for: a document and how far it was processed. */
let coloured = "";
/** The hole the cursor was last seen in, per document. */
const cursorHole = new Map<string, number | undefined>();
/** The documents that were processed on being opened, so that it is done once for each. */
const autoProcessed = new Set<string>();
/** With "narya.autoProcess", the documents waiting to be processed again once the typing stops. */
const reprocessTimers = new Map<string, NodeJS.Timeout>();
const reprocessDelay = 700;
/** The language client, once it has been started; it fails if the server cannot be started. */
let client: Promise<LanguageClient> | undefined;

export function activate(context: vscode.ExtensionContext) {
  extensionPath = context.extensionPath;
  development = context.extensionMode === vscode.ExtensionMode.Development;
  panel = new InfoPanel();
  log = vscode.window.createOutputChannel("Narya");
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.command = "narya.showPanel";
  errorMarks = vscode.languages.createDiagnosticCollection("narya");
  context.subscriptions.push(panel, log, status, errorMarks);
  registerInputMethod(context);
  client = startClient();
  // Without a server there is still highlighting and the input method; the error is shown again,
  // in the panel, by whatever asks the server for something.
  client.catch(() => undefined);

  // The argument is only given by the links in a hole's hover: the position of that hole.
  const command = (name: string, f: (at?: number) => void | Promise<unknown>) =>
    context.subscriptions.push(vscode.commands.registerCommand(name, (at?: unknown) => void f(typeof at === "number" ? at : undefined)));

  command("narya.next", () => active()?.session.next());
  command("narya.undo", () => active()?.session.undo());
  command("narya.goto", () => {
    const a = active();
    if (a) a.session.goto(cursor(a.editor));
  });
  command("narya.processAll", () => active()?.session.processAll());
  command("narya.retractAll", () => active()?.session.retractAll());
  command("narya.solve", solve);
  command("narya.split", split);
  command("narya.search", (at) => {
    const h = holeAtCursor(at);
    if (h) return h.session.search(h.hole);
  });
  command("narya.echo", () => queryTerm("echo"));
  command("narya.synth", () => queryTerm("synth"));
  command("narya.showHole", (at) => {
    const h = holeAtCursor(at);
    if (h) return h.session.showHole(h.hole);
  });
  command("narya.showAllHoles", () => active()?.session.showAllHoles());
  command("narya.nextHole", () => jumpToHole((s, at) => s.nextHole(at)));
  command("narya.prevHole", () => jumpToHole((s, at) => s.prevHole(at)));
  command("narya.showPanel", () => panel.show(false));
  context.subscriptions.push(
    // A name in the panel's list of messages was clicked.
    vscode.commands.registerCommand(revealCommand, (packed: string) => {
      const [uri, index, name] = commandArgs<[string, number, string]>(packed);
      const at = sessions.get(uri)?.definedIn(index, name);
      if (at !== undefined) return reveal(vscode.Uri.parse(uri), at, name.length);
    }),
  );
  context.subscriptions.push(
    // The line of an error in the panel's list of errors was clicked.
    vscode.commands.registerCommand(revealCommandStart, (packed: string) => {
      const [uri, index] = commandArgs<[string, number]>(packed);
      const at = sessions.get(uri)?.startOf(index);
      if (at !== undefined) return reveal(vscode.Uri.parse(uri), at, 0);
    }),
  );
  context.subscriptions.push(
    // A suggested term in the panel was clicked.
    vscode.commands.registerCommand(solveWithCommand, async (packed: string) => {
      const [uri, name, term] = commandArgs<[string, string, string]>(packed);
      const session = sessions.get(uri);
      const hole = session?.holes.find((h) => `?${h.number}` === name);
      if (!session || !hole) return;
      const at = await session.solve(hole, term);
      // Back to the editor, inside the first new hole if there is one.
      const shown = vscode.window.visibleTextEditors.find((e) => e.document === session.doc);
      const editor = await vscode.window.showTextDocument(session.doc, shown?.viewColumn);
      if (at !== undefined) moveCursor(editor, at + 1);
    }),
  );
  features = registerFeatures(context, (doc) => sessions.get(key(doc)));
  command("narya.restart", () => {
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      dropSession(editor.document, true);
      sessionFor(editor.document);
    }
  });

  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument((e) => {
      const session = sessions.get(key(e.document));
      if (session) {
        if (session.handleEdit(e)) reprocessLater(e.document);
        redraw(e.document);
      }
    }),
    vscode.workspace.onDidCloseTextDocument((doc) => {
      autoProcessed.delete(key(doc));
      clearTimeout(reprocessTimers.get(key(doc)));
      reprocessTimers.delete(key(doc));
      dropSession(doc);
    }),
    // The panel shows the goal of the hole the cursor is in.
    vscode.window.onDidChangeTextEditorSelection((e) => {
      const doc = e.textEditor.document;
      const session = sessions.get(key(doc));
      if (!session || e.textEditor !== vscode.window.activeTextEditor) return;
      const hole = session.holeAt(cursor(e.textEditor))?.number;
      if (hole !== cursorHole.get(key(doc))) redraw(doc);
    }),
    vscode.window.onDidChangeVisibleTextEditors((editors) => editors.forEach((e) => redraw(e.document))),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) {
        redraw(editor.document);
        processOnOpen(editor);
      } else status.hide();
    }),
  );
  processOnOpen(vscode.window.activeTextEditor);
}

const autoProcess = () => config().get<boolean>("autoProcess") ?? true;

/** With "narya.autoProcess", process a Narya file the first time it is shown. */
function processOnOpen(editor: vscode.TextEditor | undefined) {
  const doc = editor?.document;
  if (!doc || doc.languageId !== "narya" || !autoProcess()) return;
  if (autoProcessed.has(key(doc)) || sessions.has(key(doc))) return;
  autoProcessed.add(key(doc));
  void sessionFor(doc).processAll();
}

/** With "narya.autoProcess", process a document again a moment after the last edit to it. */
function reprocessLater(doc: vscode.TextDocument) {
  if (!autoProcess()) return;
  const k = key(doc);
  clearTimeout(reprocessTimers.get(k));
  reprocessTimers.set(
    k,
    setTimeout(() => {
      reprocessTimers.delete(k);
      const session = sessions.get(k);
      if (!session) return;
      // Whatever is running has to finish, and retract what the edit touched, first.
      if (session.busy) reprocessLater(doc);
      else void session.processAll();
    }, reprocessDelay),
  );
}

export async function deactivate() {
  sessions.clear();
  // Stopping the server stops its workers.
  await (await client?.catch(() => undefined))?.stop();
}

const key = (doc: vscode.TextDocument) => doc.uri.toString();

/** Show a place in a document, in the editor that has it if there is one, and select it. */
async function reveal(uri: vscode.Uri, offset: number, length: number) {
  const doc = await vscode.workspace.openTextDocument(uri);
  const selection = new vscode.Range(doc.positionAt(offset), doc.positionAt(offset + length));
  const viewColumn = vscode.window.visibleTextEditors.find((e) => e.document === doc)?.viewColumn;
  await vscode.window.showTextDocument(doc, { selection, viewColumn });
}
const cursor = (editor: vscode.TextEditor) => editor.document.offsetAt(editor.selection.active);
const config = () => vscode.workspace.getConfiguration("narya");

// The server to run: the one in the settings; or else the one that comes with a packaged
// extension (bin/narya-lsp, or bin/narya-lsp.exe on Windows; see DEVELOPMENT.md); or else the one
// built in the repository.
// When the extension is run from the repository, the one built there comes first, so that a
// server that was packaged earlier does not hide a newer build.
function serverPath(): string {
  const configured = config().get<string>("serverPath");
  if (configured) return configured;
  const bundled = path.join(extensionPath, "bin", process.platform === "win32" ? "narya-lsp.exe" : "narya-lsp");
  const built = path.join(extensionPath, "..", "server", "_build", "default", "bin", "server.exe");
  if (development && fs.existsSync(built)) return built;
  if (!fs.existsSync(bundled)) return built;
  // Unpacking a package can lose the permission to execute, where there is one.
  if (process.platform === "win32") return bundled;
  try {
    fs.accessSync(bundled, fs.constants.X_OK);
  } catch {
    fs.chmodSync(bundled, 0o755);
  }
  return bundled;
}

/** Start the language server, and the client that talks to it. */
async function startClient(): Promise<LanguageClient> {
  const exe = serverPath();
  if (!fs.existsSync(exe)) {
    const message = `Narya server not found at ${exe}. Set narya.serverPath, or, in the repository, build it with "dune build" in server, and reload the window.`;
    void vscode.window.showErrorMessage(message);
    throw new Error(message);
  }
  const c = new LanguageClient(
    "narya",
    "Narya",
    { command: exe, args: [] },
    {
      documentSelector: [{ language: "narya" }],
      outputChannel: log,
      // Workers are started with the "parametric" setting current at the time.
      initializationOptions: { parametric: config().get<boolean>("parametric") ?? false },
      synchronize: { configurationSection: "narya" },
    },
  );
  c.onNotification(Method.workerExited, (e: WorkerExited) => {
    const doc = vscode.workspace.textDocuments.find((d) => key(d) === e.uri);
    log.appendLine(`the Narya worker for ${doc?.fileName ?? e.uri} exited with code ${e.code}`);
    if (doc && sessions.has(e.uri)) {
      dropSession(doc);
      void vscode.window.showErrorMessage("The Narya session of this file stopped; what was processed is lost. See the Narya output channel.");
    }
  });
  // If the server itself stops, the workers and everything they had processed go with it.
  c.onDidChangeState((e) => {
    if (e.oldState === State.Running) {
      const docs = vscode.workspace.textDocuments.filter((d) => sessions.has(key(d)));
      sessions.clear();
      docs.forEach(redraw);
    }
  });
  await c.start();
  return c;
}

/** The session for a document.  The server starts a worker for it at the first request. */
function sessionFor(doc: vscode.TextDocument): Session {
  const k = key(doc);
  const existing = sessions.get(k);
  if (existing) return existing;
  const server = new DocumentServer(async (method, params) => (await client!).sendRequest(method, params), k);
  const session = new Session(doc, server, () => redraw(doc));
  sessions.set(k, session);
  panel.show();
  return session;
}

/** Forget a document's session, and if [restart], also stop its Narya session on the server. */
function dropSession(doc: vscode.TextDocument, restart = false) {
  const session = sessions.get(key(doc));
  if (!session) return;
  sessions.delete(key(doc));
  if (restart) session.restart().catch((err) => log.appendLine(`could not restart: ${err}`));
  redraw(doc);
}

function active(): { editor: vscode.TextEditor; session: Session } | undefined {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.languageId !== "narya") {
    void vscode.window.showInformationMessage("Open a Narya (.ny) file first.");
    return undefined;
  }
  return { editor, session: sessionFor(editor.document) };
}

/** The hole under the cursor; or the one at a position, where the cursor is then put. */
function holeAtCursor(at?: number): { editor: vscode.TextEditor; session: Session; hole: Hole } | undefined {
  const a = active();
  if (!a) return undefined;
  if (at !== undefined && a.session.holeAt(at)) moveCursor(a.editor, at);
  const hole = a.session.holeAt(cursor(a.editor));
  if (!hole) {
    void vscode.window.showInformationMessage("Place the cursor on a hole (?) in the processed region.");
    return undefined;
  }
  return { ...a, hole };
}

/** Solve the hole under the cursor with what is written inside it, prompting only if it is empty. */
async function solve(where?: number) {
  const h = holeAtCursor(where);
  if (!h) return;
  let term = h.session.holeContents(h.hole);
  if (term === "") {
    const typed = await vscode.window.showInputBox({
      prompt: `Solve hole ?${h.hole.number} with (or type the term inside the hole first)`,
      placeHolder: "term",
      ignoreFocusOut: true,
    });
    if (!typed) return;
    term = typed;
  }
  const at = await h.session.solve(h.hole, term);
  // Put the cursor inside the first new hole, ready to type.
  if (at !== undefined) moveCursor(h.editor, at + 1);
}

/** Split the hole under the cursor on what is written inside it, or on the goal if it is empty, and solve it with the result. */
async function split(where?: number) {
  const h = holeAtCursor(where);
  if (!h) return;
  const at = await h.session.split(h.hole, h.session.holeContents(h.hole));
  // Inside the first new hole, or inside this one if the proposed term was left in it.
  if (at !== undefined) moveCursor(h.editor, at + 1);
}

/** echo or synth what is written in the hole under the cursor, or a term prompted for. */
async function queryTerm(kind: "echo" | "synth") {
  const a = active();
  if (!a) return;
  const hole = a.session.holeAt(cursor(a.editor));
  let term = hole ? a.session.holeContents(hole) : "";
  if (term === "") {
    const typed = await vscode.window.showInputBox({
      prompt: `${kind === "echo" ? "Normalize" : "Synthesize the type of"}${hole ? ` (in hole ?${hole.number})` : ""}`,
      placeHolder: "term",
      ignoreFocusOut: true,
    });
    if (!typed) return;
    term = typed;
  }
  await a.session.query(kind, term, hole);
}

function jumpToHole(pick: (session: Session, at: number) => Hole | undefined) {
  const a = active();
  if (!a) return;
  const hole = pick(a.session, cursor(a.editor));
  if (hole) moveCursor(a.editor, hole.start + 1);
  else void vscode.window.showInformationMessage("No open holes in the processed region.");
}

function moveCursor(editor: vscode.TextEditor, offset: number) {
  const pos = editor.document.positionAt(offset);
  editor.selection = new vscode.Selection(pos, pos);
  editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

/** Bring decorations, diagnostics, the status bar and the panel in line with a document's session. */
function redraw(doc: vscode.TextDocument) {
  if (doc.languageId !== "narya") return;
  const session = sessions.get(key(doc));
  const range = ([s, e]: [number, number]) => new vscode.Range(doc.positionAt(s), doc.positionAt(e));

  for (const editor of vscode.window.visibleTextEditors.filter((e) => e.document === doc)) {
    editor.setDecorations(processedDecoration, session && session.processed.length > 0 ? [range([0, session.frontier])] : []);
    editor.setDecorations(
      holeDecoration,
      session?.holes.map((h) => {
        const hover = new vscode.MarkdownString();
        const goal = session.goalOf(h);
        if (goal) hover.appendCodeblock(goal.message, "narya");
        // What the lightbulb offers too, but here on the hole itself: where the lightbulb goes
        // is up to VS Code.
        const link = (title: string, name: string) => `[${title}](command:${name}?${encodeURIComponent(JSON.stringify([h.start + 1]))})`;
        hover.isTrusted = { enabledCommands: ["narya.solve", "narya.split", "narya.search", "narya.showHole"] };
        hover.appendMarkdown(`hole ?${h.number} — ${link("Solve", "narya.solve")} · ${link("Split", "narya.split")} · ${link("Search", "narya.search")} · ${link("Show context", "narya.showHole")}\n\n`);
        hover.appendMarkdown(`Or type a term inside, then Ctrl+C Ctrl+Space to solve, Ctrl+C Ctrl+Y to split.`);
        return { range: range([h.start, h.end]), renderOptions: { after: { contentText: String(h.number) } }, hoverMessage: hover };
      }) ?? [],
    );
  }

  errorMarks.set(
    doc.uri,
    session?.errorMarks().map((m) => {
      const d = new vscode.Diagnostic(range([m.start, m.end]), m.message.message, vscode.DiagnosticSeverity.Error);
      d.source = "narya";
      if (m.message.code) d.code = m.message.code;
      return d;
    }) ?? [],
  );

  if (doc === vscode.window.activeTextEditor?.document) {
    if (session) {
      const failed = session.failures();
      const errors = failed > 0 ? `, ${failed} failed` : "";
      status.text = session.busy ? "$(sync~spin) Narya" : `Narya: ${session.processed.length} processed${errors}`;
      status.tooltip = "Show the Narya info panel";
      status.show();
    } else status.hide();
    // The list of what the processed commands reported is left out while a file is being
    // processed, when it would be rebuilt after every command.
    const busy = session?.busy ?? false;
    const editor = vscode.window.activeTextEditor;
    const at = editor && session ? session.holeAt(cursor(editor)) : undefined;
    const hole = at?.number;
    cursorHole.set(key(doc), hole);
    // Asked for here if they are not known; this is called again when they arrive.
    const suggestions = at && !busy ? session?.suggestionsFor(at) : undefined;
    // The colours of names follow what has been processed.
    const state = `${key(doc)} ${session?.processed.length ?? 0} ${session?.frontier ?? 0}`;
    if (!busy && state !== coloured) {
      coloured = state;
      features?.refresh();
    }
    panel.update({ response: session?.response, busy, processed: session?.processed.length ?? 0, history: busy ? undefined : session?.history(), errors: busy ? undefined : session?.errors(), uri: key(doc), currentHole: hole === undefined ? undefined : `?${hole}`, suggestions, search: at && !busy ? session?.searchResultsFor(at) : undefined });
  }
}
