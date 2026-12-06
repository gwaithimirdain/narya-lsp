// What a session needs from the server: the custom requests about one document.  The extension
// implements this on top of vscode-languageclient (extension.ts), and the tests on a bare JSON-RPC
// connection, so this file has no VS Code dependency.

import { CommandResult, DefinitionResult, ExecResult, Method, Position, Suggestion, SymbolKind, UndoResult } from "./protocol";

/** Sends a request to the server and waits for its result. */
export type Send = <T>(method: string, params: object) => Promise<T>;

export class DocumentServer {
  constructor(
    private readonly send: Send,
    readonly uri: string,
  ) {}

  /**
   * Parse and execute the next command at or after [from] in the given version of the document.
   * With [keep], a command that fails is kept as failed, so that those after it can be processed:
   * its instantAfter is then a new instant, and its errors are not published as diagnostics.
   */
  exec(from: Position, version?: number, keep = false): Promise<ExecResult> {
    return this.send(Method.exec, { textDocument: { uri: this.uri, version }, from, keep });
  }

  /** Run a complete command such as solve, split, echo or synth. */
  command(text: string): Promise<CommandResult> {
    return this.send(Method.command, { textDocument: { uri: this.uri }, text });
  }

  undoTo(instant: string): Promise<UndoResult> {
    return this.send(Method.undoTo, { textDocument: { uri: this.uri }, instant });
  }

  goals(): Promise<Pick<UndoResult, "goals">> {
    return this.send(Method.goals, { textDocument: { uri: this.uri } });
  }

  /** Where the name under the cursor, as the processed commands see it, was defined. */
  definition(name: string): Promise<DefinitionResult> {
    return this.send(Method.definition, { textDocument: { uri: this.uri }, name });
  }

  /** The type of the constant with that name, as synth prints it ("f\n  : A → B"), or null. */
  async typeOf(name: string): Promise<string | null> {
    return (await this.send<{ type: string | null }>(Method.typeOf, { textDocument: { uri: this.uri }, name })).type;
  }

  /** The constants in scope after the processed commands, with their kinds. */
  async symbols(): Promise<Record<string, SymbolKind>> {
    return (await this.send<{ symbols: Record<string, SymbolKind> }>(Method.symbols, { textDocument: { uri: this.uri } })).symbols;
  }

  /** Terms that would solve the hole with that number, each tried against its goal. */
  /** A search through the constants in scope for terms that solve a hole; it can take seconds. */
  async search(hole: number, budget?: number): Promise<Suggestion[]> {
    return (await this.send<{ suggestions: Suggestion[] }>(Method.search, { textDocument: { uri: this.uri }, hole, budget })).suggestions;
  }

  async suggest(hole: number): Promise<Suggestion[]> {
    return (await this.send<{ suggestions: Suggestion[] }>(Method.suggest, { textDocument: { uri: this.uri }, hole })).suggestions;
  }

  /** Stop the document's Narya session; the next request starts a new one. */
  restart(): Promise<null> {
    return this.send(Method.restart, { textDocument: { uri: this.uri } });
  }
}
