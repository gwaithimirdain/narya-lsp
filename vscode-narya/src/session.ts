// The state of one document being processed step by step, ProofGeneral style: a list of processed
// commands, the open holes, and the response to the last action.  All offsets here are UTF-16
// indexes into the document; the conversion from the server's LSP positions happens as results
// come in.  The server keeps the document's text itself (the language client sends it every
// change) and holds Narya's state for the processed commands.
//
// A command that fails is processed too, as Narya does when it loads a file: it is kept as failed,
// with its errors, and the commands after it are processed.  Only a syntax error stops processing.
//
// Holes work as in Narya's ProofGeneral mode: when a command is processed, each `?` in it is
// replaced by an empty `¿ʔ` region.  Narya keeps the text inside such a region verbatim without
// parsing it, so the user can type a candidate term there even though it is inside the processed
// region, and then solve the hole with it.

import * as vscode from "vscode";
import { DocumentServer } from "./client";
import { positionConverter } from "./positions";
import { CommandResult, Diagnostic, Suggestion, SymbolKind } from "./protocol";
import { findIdentifier, findMember, startsWithOption } from "./highlight";
import { indentStart, parseHoleMarkers } from "./reformat";

/** A command that has been processed, and the instants before and after it. */
export interface Processed {
  start: number;
  end: number;
  instantBefore: string;
  instantAfter: string;
  /**
   * What processing it reported about the document itself, so without the goals of its holes and
   * without what the files it imports reported, and what it printed.
   */
  messages: Message[];
  output: string;
  /** Whether the command failed.  It is processed all the same, and what it defines is failed. */
  failed: boolean;
  /** Its errors, where they are in the document. */
  errors: ErrorMark[];
}

/** An error of a processed command: its place in the document, as offsets, and what it says. */
export interface ErrorMark {
  start: number;
  end: number;
  message: Message;
}

/** The errors of one processed command that failed, for the info panel's list. */
export interface ErrorEntry {
  /** Which processed command this is, counting from 0. */
  index: number;
  /** The line it starts on, counting from 1. */
  line: number;
  messages: Message[];
}

/** What one processed command reported, for the info panel's list. */
export interface HistoryEntry {
  /** Which processed command this is, counting from 0. */
  index: number;
  messages: Message[];
  output: string;
}

/** An open hole: the range of its `¿…ʔ` region (or `?`, before conversion) in the document. */
export interface Hole {
  number: number;
  start: number;
  end: number;
}

export interface Message {
  severity: string;
  code: string;
  message: string;
  hole?: string;
  /** Whether the message is about a file that the command was importing, not about the document. */
  imported?: boolean;
}

/** What the last action produced, for the info panel. */
export interface Response {
  title: string;
  ok: boolean;
  messages: Message[];
  output: string;
  goals: Message[];
}

/** "failed": the command failed and was kept as failed, so the next one can be processed. */
export type StepResult = "ok" | "failed" | "error" | "eof";

const OPEN = "¿";
const CLOSE = "ʔ";

const last = <T>(xs: T[]): T | undefined => xs[xs.length - 1];

export class Session {
  processed: Processed[] = [];
  holes: Hole[] = [];
  response?: Response;
  /** The goals of all open holes, as of the last response from the server. */
  goals: Message[] = [];
  busy = false;
  private initialInstant?: string;
  /**
   * Whether the text began with an "option" command when its first command was last processed;
   * undefined if nothing has been given to the server's Narya session yet.
   */
  private option?: boolean;
  private symbolTable?: { state: string; table: Promise<Record<string, SymbolKind>> };
  /** The suggestions last asked for: for which hole in which state, and what came back, if it has. */
  private suggested?: { state: string; items?: Suggestion[] };
  /** What the last search found, and for which hole in which state. */
  private searched?: { state: string; items: Suggestion[] };
  private applying = false;
  private pendingRetract?: number;
  /** The parse error that stopped processing, and where the command that has it starts. */
  private stopped?: { start: number; message: Message };

  constructor(
    readonly doc: vscode.TextDocument,
    readonly server: DocumentServer,
    private readonly changed: () => void,
  ) {}

  /**
   * What the processed commands reported, in order: only those that reported something.  Retracting
   * a command removes it from this list too.  Errors are in a list of their own: see [errors].
   */
  history(): HistoryEntry[] {
    return this.processed
      .map((p, index) => ({ index, messages: p.messages.filter((m) => !isError(m)), output: p.output }))
      .filter((e) => e.messages.length > 0 || e.output.trim() !== "");
  }

  /**
   * The errors of the processed commands that failed, in order, and after them the parse error
   * that stopped processing, if one did.
   */
  errors(): ErrorEntry[] {
    const line = (offset: number) => this.doc.positionAt(offset).line + 1;
    const entries = this.processed
      .map((p, index) => ({ index, line: line(p.start), messages: p.messages.filter(isError) }))
      .filter((e) => e.messages.length > 0);
    if (this.stopped) entries.push({ index: this.processed.length, line: line(this.stopped.start), messages: [this.stopped.message] });
    return entries;
  }

  /**
   * How many commands failed with errors of their own, the one that did not parse included.  One
   * that only failed because something it uses failed has none, and is not counted.
   */
  failures(): number {
    return this.processed.filter((p) => p.errors.length > 0).length + (this.stopped ? 1 : 0);
  }

  /** Where the errors of the processed commands are, for the editor to mark. */
  errorMarks(): ErrorMark[] {
    return this.processed.flatMap((p) => p.errors);
  }

  /** Where the processed command number [index] starts. */
  startOf(index: number): number | undefined {
    return index === this.processed.length ? this.stopped?.start : this.processed[index]?.start;
  }

  /**
   * Where the processed command number [index] names [name], which it defines: the first place the
   * name occurs in it, or failing that the start of the command.
   */
  definedIn(index: number, name: string): number | undefined {
    const p = this.processed[index];
    if (!p) return undefined;
    const at = findIdentifier(this.doc.getText(this.range(p.start, p.end)), name);
    return p.start + Math.max(at, 0);
  }

  /**
   * Where the name under the cursor was defined, as the processed commands see it.  A constructor
   * or a field can belong to several types; then there is a place for each.
   */
  async definition(name: string): Promise<vscode.Location[]> {
    const r = await this.server.definition(name);
    const found: vscode.Location[] = [];
    for (const place of r.places) {
      // The text in which to look, where it starts, and the document it is in.
      let doc = this.doc;
      let start: number;
      let end: number;
      if ("uri" in place) {
        doc = await vscode.workspace.openTextDocument(vscode.Uri.parse(place.uri));
        start = doc.offsetAt(new vscode.Position(place.range.start.line, place.range.start.character));
        end = doc.offsetAt(new vscode.Position(place.range.end.line, place.range.end.character));
        // The place is the name of the type; its constructors and fields come after it.
        if (r.member) end = doc.getText().length;
      } else {
        const p = this.processed.find((p) => p.instantBefore === place.instantBefore && p.instantAfter === place.instantAfter);
        if (!p) continue;
        [start, end] = [p.start, p.end];
      }
      const text = doc.getText(new vscode.Range(doc.positionAt(start), doc.positionAt(end)));
      const at = r.member ? findMember(text, r.member.kind, r.member.name) : "uri" in place ? 0 : findIdentifier(text, name);
      // Not found: the type, or the command, will have to do.
      const from = start + Math.max(at, 0);
      const length = at < 0 ? 0 : r.member ? r.member.name.length : name.length;
      found.push(new vscode.Location(doc.uri, new vscode.Range(doc.positionAt(from), doc.positionAt(from + length))));
    }
    // In the order of the text, file by file.
    return found.sort((a, b) => a.uri.toString().localeCompare(b.uri.toString()) || a.range.start.compareTo(b.range.start));
  }

  /** The constants in scope after the processed commands, with their kinds; asked once per state. */
  symbols(): Promise<Record<string, SymbolKind>> {
    const state = `${this.processed.length} ${last(this.processed)?.instantAfter ?? ""}`;
    if (!this.symbolTable || this.symbolTable.state !== state) this.symbolTable = { state, table: this.server.symbols() };
    return this.symbolTable.table;
  }

  /** The end of the processed region. */
  get frontier(): number {
    return last(this.processed)?.end ?? 0;
  }

  next() {
    return this.run(() => this.step());
  }

  processAll() {
    return this.run(async () => {
      let r: StepResult;
      do {
        r = await this.step();
        this.changed();
      } while (r === "ok" || r === "failed");
      // The last response is "End of file" then.  With errors on the way, their list says enough.
      if (r === "eof" && this.failures() > 0) this.response = this.plainResponse("", []);
      return r;
    });
  }

  /** Process up to the cursor, or retract back to it. */
  goto(offset: number) {
    return this.run(async () => {
      if (offset < this.frontier) return this.retract(offset);
      let r: StepResult = "ok";
      while ((r === "ok" || r === "failed") && this.frontier < offset) {
        r = await this.step();
        this.changed();
      }
    });
  }

  undo() {
    return this.run(async () => {
      const l = last(this.processed);
      if (l) await this.retract(l.start);
      else this.response = this.plainResponse("Nothing to undo", [info("Nothing has been processed yet.")]);
    });
  }

  retractAll() {
    return this.run(() => this.retract(0));
  }

  retractTo(offset: number) {
    return this.run(() => this.retract(offset));
  }

  /**
   * Solve a hole with a term.  On success the term replaces the hole region in the document, and
   * the position of the first new hole in it, if any, is returned.
   */
  solve(hole: Hole, term: string): Promise<number | undefined> {
    return this.run(() => this.solveWith(hole, term));
  }

  private async solveWith(hole: Hole, term: string): Promise<number | undefined> {
    {
      const column = this.doc.positionAt(hole.start).character;
      const r = await this.server.command(`solve ${hole.number} ${column} := ${term}`);
      this.response = this.commandResponse("", r);
      if (!r.ok) return undefined;
      let inserted: string;
      let newHoles: Hole[];
      if (reformatting()) {
        // Narya printed the term (parenthesized if needed) for a margin reduced by the hole's
        // column; indent its continuation lines to that column, as ProofGeneral does.
        const marked = parseHoleMarkers(this.withEol(r.reformatted.trimEnd().replace(/\n/g, "\n" + " ".repeat(column))));
        inserted = marked.text;
        newHoles = marked.holes.map((h) => ({ number: h.number, start: hole.start + h.start, end: hole.start + h.end }));
      } else {
        inserted = r.parenthesized ? `(${term})` : term;
        const shift = r.parenthesized ? 1 : 0;
        newHoles = r.holes.map((h) => ({
          number: h.number,
          start: hole.start + shift + h.start,
          end: hole.start + shift + h.end,
        }));
      }
      await this.replace(hole.start, hole.end, inserted);
      this.holes = this.holes.filter((h) => h !== hole).concat(newHoles);
      await this.delimitHoles(newHoles);
      return newHoles[0]?.start;
    }
  }

  /**
   * Ask Narya to split a hole on a term, or on the goal if the term is empty, and solve the hole
   * with the term it proposes.  Returns the position of the first new hole, or the hole's own if
   * the proposed term could not be used as it is: it is then left inside the hole region for the
   * user to edit and solve.
   */
  split(hole: Hole, term: string): Promise<number | undefined> {
    return this.run(async () => {
      const r = await this.server.command(`split ${hole.number} := ${term.trim() === "" ? "_" : term}`);
      this.response = this.commandResponse("", r);
      if (!r.ok) return undefined;
      // The reformatted term marks its holes as ⁇n¿ʔ; the numbers are meaningless here.
      const proposed = this.withEol(r.reformatted.trim().replace(/⁇\d+/g, ""));
      const at = await this.solveWith(hole, proposed);
      if (this.response.ok) return at ?? hole.start;
      await this.replace(hole.start + 1, hole.end - 1, proposed);
      hole.end = hole.start + 2 + proposed.length;
      this.response.messages.push(info("The proposed term could not solve the hole as it is: edit it in the hole, then solve it."));
      return hole.start;
    });
  }

  /** Show the context and type of one hole, re-evaluated in the current state. */
  showHole(hole: Hole) {
    return this.run(async () => {
      const r = await this.server.command(`show hole ${hole.number}`);
      this.goals = r.goals.map(plain);
      this.response = {
        title: `?${hole.number}`,
        ok: r.ok,
        messages: r.diagnostics.filter((d) => d.hole === null).map(plain),
        output: "",
        goals: r.diagnostics.filter((d) => d.hole !== null).map(plain),
      };
    });
  }

  /** Show the context and type of every open hole. */
  showAllHoles() {
    return this.run(async () => {
      const r = await this.server.goals();
      this.goals = r.goals.map(plain);
      this.response = { title: "All open holes", ok: true, messages: [], output: "", goals: this.goals };
    });
  }

  /** The goal of a hole, as of the last response from the server. */
  goalOf(hole: Hole): Message | undefined {
    return this.goals.find((g) => g.hole === `?${hole.number}`);
  }

  /**
   * Terms that would solve a hole, if they are known.  If not, the server is asked, unless it is
   * at work, and [changed] is called when they are: they are for the state the document is in, so
   * they are asked for again once a command is processed or a hole is solved.
   */
  suggestionsFor(hole: Hole): Suggestion[] | undefined {
    const state = this.stateOf(hole);
    if (this.suggested?.state === state) return this.suggested.items;
    if (this.busy) return undefined;
    const asked: { state: string; items?: Suggestion[] } = { state };
    this.suggested = asked;
    this.server
      .suggest(hole.number)
      .then(
        (items) => (asked.items = items),
        () => (asked.items = []),
      )
      .finally(() => {
        if (this.suggested === asked) this.changed();
      });
    return undefined;
  }

  /** A hole in the state the document is in: what suggestions and search results are for. */
  private stateOf(hole: Hole): string {
    return `${hole.number} ${this.processed.length} ${this.holes.map((h) => h.number).join(",")}`;
  }

  /** Search through the constants in scope for terms that solve a hole, which can take seconds. */
  search(hole: Hole) {
    return this.run(async () => {
      const state = this.stateOf(hole);
      try {
        this.searched = { state, items: await this.server.search(hole.number) };
      } catch {
        this.searched = { state, items: [] };
      }
    });
  }

  /** What a search found for a hole, if one was made in the state the document is in. */
  searchResultsFor(hole: Hole): Suggestion[] | undefined {
    return this.searched?.state === this.stateOf(hole) ? this.searched.items : undefined;
  }

  /** echo or synth a term, in the context of a hole if one is given. */
  query(kind: "echo" | "synth", term: string, hole?: Hole) {
    return this.run(async () => {
      const text = `${kind}${hole ? ` in ${hole.number}` : ""} ${term}`;
      // With nothing processed, this fixes the type theory (see beforeFirst).
      this.option ??= false;
      const r = await this.server.command(text);
      this.response = this.commandResponse(term, r);
    });
  }

  holeAt(offset: number): Hole | undefined {
    return this.holes.find((h) => h.start <= offset && offset <= h.end);
  }

  /** The text inside a hole region, trimmed. */
  holeContents(hole: Hole): string {
    return this.doc.getText(this.range(hole.start + 1, hole.end - 1)).trim();
  }

  nextHole(offset: number): Hole | undefined {
    const sorted = [...this.holes].sort((a, b) => a.start - b.start);
    return sorted.find((h) => h.start > offset) ?? sorted[0];
  }

  prevHole(offset: number): Hole | undefined {
    const sorted = [...this.holes].sort((a, b) => b.start - a.start);
    return sorted.find((h) => h.end < offset) ?? sorted[0];
  }

  /**
   * React to the user editing the document.  Edits strictly inside a hole region just resize it;
   * any other edit inside the processed region retracts back to it, as ProofGeneral does.
   * Returns whether the user changed anything outside the holes: something to process again.
   */
  handleEdit(e: vscode.TextDocumentChangeEvent): boolean {
    if (this.applying || e.contentChanges.length === 0) return false;
    let retract: number | undefined;
    let outside = false;
    // Ranges refer to the document before the whole event, so apply the shifts from the end.
    const changes = [...e.contentChanges].sort((a, b) => b.rangeOffset - a.rangeOffset);
    for (const c of changes) {
      const end = c.rangeOffset + c.rangeLength;
      const hole = this.holes.find((h) => h.start + 1 <= c.rangeOffset && end <= h.end - 1);
      if (hole) {
        const delta = c.text.length - c.rangeLength;
        this.shiftFrom(end, delta, hole);
        hole.end += delta;
        continue;
      }
      outside = true;
      this.stopped = undefined;
      const f = this.frontier;
      // Typing whitespace right after the last processed command doesn't touch it.
      const touches = c.rangeOffset < f || (c.rangeOffset === f && c.text !== "" && !/^\s/.test(c.text));
      if (touches) retract = Math.min(retract ?? Infinity, c.rangeOffset);
    }
    if (retract === undefined) return outside;
    if (this.busy) this.pendingRetract = Math.min(this.pendingRetract ?? Infinity, retract);
    else void this.retractTo(retract);
    return outside;
  }

  /** Stop the document's Narya session on the server, for a fresh start. */
  restart() {
    return this.server.restart();
  }

  // ---- internals ----

  /** Parse and execute the next command after the frontier. */
  private async step(): Promise<StepResult> {
    if (this.processed.length === 0) await this.beforeFirst();
    // The response is about the document as it is now, which may change before it arrives.
    const text = this.doc.getText();
    const at = positionConverter(text);
    this.stopped = undefined;
    const r = await this.server.exec(at.positionAt(this.frontier), this.doc.version, true);

    if (r.eof) {
      this.response = this.plainResponse("End of file", [info("No more commands to process.")]);
      return "eof";
    }
    const goals = r.goals.map(plain);
    this.goals = goals;
    if ("parseError" in r) {
      // The server marks the error in the document, as a diagnostic.  Here it goes to the list of
      // errors, after those of the processed commands.
      this.stopped = { start: at.offsetAt(r.start), message: plain(r.parseError) };
      this.response = { title: "", ok: false, messages: [], output: "", goals };
      return "error";
    }
    const start = at.offsetAt(r.range.start);
    const end = at.offsetAt(r.range.end);
    const messages = r.diagnostics.map(plain);
    // No title: the editor shows which command this is, and the messages speak for themselves.
    this.response = { title: "", ok: r.ok, messages, output: r.output, goals };
    // A command that failed and could not be kept as failed: nothing after it can be processed.
    if (!r.ok && r.instantAfter === r.instantBefore) return "error";
    this.initialInstant ??= r.instantBefore;
    const processed: Processed = {
      start,
      end,
      instantBefore: r.instantBefore,
      instantAfter: r.instantAfter,
      messages: messages.filter((m) => m.hole === undefined && (!m.imported || (!r.ok && isError(m)))),
      // What an import prints is printed by the file it loads.
      output: messages.some((m) => m.imported) ? "" : r.output,
      failed: !r.ok,
      // An error without a place of its own in the document is one of the whole command.
      errors: r.ok
        ? []
        : r.diagnostics
            .filter((d) => isError(d))
            .map((d) => ({
              start: d.range && d.file == null ? at.offsetAt(d.range.start) : start,
              end: d.range && d.file == null ? at.offsetAt(d.range.end) : end,
              message: plain(d),
            })),
    };
    this.processed.push(processed);
    if (!r.ok) return "failed";
    const reformatted = this.withEol(r.reformatted.trimEnd());
    if (reformatting() && reformatted.trim() !== "") {
      // Replace the command (with its indentation, which Narya prints too) by its reformatted
      // version, in which the holes are marked ⁇N¿ʔ.  The comments after the command are outside
      // its range, as they are outside what Narya prints.
      const from = indentStart(text, start);
      const marked = parseHoleMarkers(reformatted);
      if (marked.text !== text.slice(from, end)) await this.replace(from, end, marked.text);
      processed.start = from + (marked.text.length - marked.text.trimStart().length);
      this.holes.push(...marked.holes.map((h) => ({ number: h.number, start: from + h.start, end: from + h.end })));
    } else {
      const newHoles = r.holes.map((h) => ({ number: h.number, start: at.offsetAt(h.range.start), end: at.offsetAt(h.range.end) }));
      this.holes.push(...newHoles);
      await this.delimitHoles(newHoles);
    }
    return "ok";
  }

  /**
   * Narya fixes the type theory once, by the "option" command that a file may begin with or else
   * by the first command that needs it, and undoing does not take that back.  So when the first
   * command is processed again, and there is or was an "option" command, Narya is started afresh.
   */
  private async beforeFirst() {
    const option = startsWithOption(this.doc.getText());
    if (this.option !== undefined && (option || this.option)) {
      await this.server.restart();
      this.initialInstant = undefined;
    }
    this.option = option;
  }

  /** Replace each new hole written as a bare `?` by an empty, editable `¿ʔ` region. */
  private async delimitHoles(holes: Hole[]) {
    for (const h of [...holes].sort((a, b) => b.start - a.start)) {
      if (this.doc.getText(this.range(h.start, h.end)) !== "?") continue;
      await this.replace(h.start, h.end, OPEN + CLOSE);
      h.end = h.start + 2;
    }
  }

  /** Retract every processed command that ends at or after [offset]. */
  private async retract(offset: number) {
    let keep = this.processed.length;
    while (keep > 0 && this.processed[keep - 1].end >= offset) keep--;
    const popped = this.processed.length - keep;
    if (popped === 0) return;
    const target = keep > 0 ? this.processed[keep - 1].instantAfter : this.initialInstant!;
    const r = await this.server.undoTo(target);
    this.processed.length = keep;
    this.stopped = undefined;
    const frontier = this.frontier;
    this.holes = this.holes.filter((h) => h.start < frontier);
    this.goals = r.goals.map(plain);
    this.response = {
      title: `Retracted ${popped} command${popped === 1 ? "" : "s"}`,
      ok: true,
      messages: [],
      output: "",
      goals: r.goals.map(plain),
    };
  }

  /** Replace a range of the document, and shift everything we track after it. */
  private async replace(start: number, end: number, text: string) {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(this.doc.uri, this.range(start, end), text);
    this.applying = true;
    try {
      if (!(await vscode.workspace.applyEdit(edit))) throw new Error("Could not edit the document.");
    } finally {
      this.applying = false;
    }
    this.shiftFrom(end, text.length - (end - start));
  }

  /** Move every tracked position at or after [pos] by [delta], except the given hole's. */
  private shiftFrom(pos: number, delta: number, except?: Hole) {
    for (const p of this.processed) {
      if (p.start >= pos) p.start += delta;
      if (p.end >= pos) p.end += delta;
      for (const e of p.errors) {
        if (e.start >= pos) e.start += delta;
        if (e.end >= pos) e.end += delta;
      }
    }
    for (const h of this.holes) {
      if (h !== except && h.start >= pos) {
        h.start += delta;
        h.end += delta;
      }
    }
  }

  /**
   * Text from Narya, which ends its lines with "\n", with the line endings of the document.  VS
   * Code would change them itself as the text is inserted, and what comes after it would then
   * not be where we take it to be.
   */
  private withEol(text: string): string {
    return this.doc.eol === vscode.EndOfLine.CRLF ? text.replace(/\r?\n/g, "\r\n") : text;
  }

  private range(start: number, end: number) {
    return new vscode.Range(this.doc.positionAt(start), this.doc.positionAt(end));
  }

  private commandResponse(title: string, r: CommandResult): Response {
    this.goals = r.goals.map(plain);
    return { title, ok: r.ok, messages: r.diagnostics.map(plain), output: r.output, goals: this.goals };
  }

  private plainResponse(title: string, messages: Message[]): Response {
    return { title, ok: true, messages, output: "", goals: this.response?.goals ?? [] };
  }

  /** Runs one action at a time, and applies any retraction that an edit asked for meanwhile. */
  private async run<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (this.busy) {
      vscode.window.setStatusBarMessage("Narya is busy", 1500);
      return undefined;
    }
    this.busy = true;
    this.changed();
    try {
      return await action();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.response = { title: "Error", ok: false, messages: [{ severity: "error", code: "", message }], output: "", goals: this.response?.goals ?? [] };
      return undefined;
    } finally {
      this.busy = false;
      const pending = this.pendingRetract;
      this.pendingRetract = undefined;
      this.changed();
      if (pending !== undefined) void this.retractTo(pending);
    }
  }
}

function plain(d: Diagnostic): Message {
  return { severity: d.severity, code: d.code, message: d.message, hole: d.hole ?? undefined, imported: d.file != null };
}

const isError = (m: { severity: string }) => m.severity === "error" || m.severity === "bug";

function info(message: string): Message {
  return { severity: "info", code: "", message };
}

function reformatting(): boolean {
  return vscode.workspace.getConfiguration("narya").get<boolean>("reformat") ?? true;
}
