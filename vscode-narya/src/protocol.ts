// The custom LSP requests of the narya-lsp server (server/lib/coordinator.ml), and what it sends
// back.  Positions are LSP positions: a line, and a character counted in UTF-16 code units.  No VS
// Code dependency, so that this can be used from tests run with node.

export interface Position {
  line: number;
  character: number;
}

export interface Range {
  start: Position;
  end: Position;
}

export const Method = {
  exec: "narya/exec",
  command: "narya/command",
  undoTo: "narya/undoTo",
  goals: "narya/goals",
  definition: "narya/definition",
  typeOf: "narya/typeOf",
  symbols: "narya/symbols",
  suggest: "narya/suggest",
  search: "narya/search",
  restart: "narya/restart",
  /** A notification from the server: the worker of a document stopped on its own. */
  workerExited: "narya/workerExited",
} as const;

export interface WorkerExited {
  uri: string;
  code: number | null;
}

export interface Diagnostic {
  severity: "hint" | "info" | "warning" | "error" | "bug";
  /** Narya's message code, such as "E0401". */
  code: string;
  message: string;
  range: Range | null;
  /** The hole's name, such as "?0", when the message is the goal of a hole. */
  hole: string | null;
  /** The file the message is about, when that is a file the command was importing. */
  file: string | null;
  /** Another place in the document that the message is about. */
  related?: { range: Range; message: string };
}

interface CommandFields {
  instantBefore: string;
  instantAfter: string;
  ok: boolean;
  diagnostics: Diagnostic[];
  /** What echo or synth printed. */
  output: string;
  /** Whether the solving term needs parentheses where it is inserted. */
  parenthesized: boolean;
  /** The command pretty-printed; for solve and split, just the term. */
  reformatted: string;
  /** The goals of all open holes, after the command. */
  goals: Diagnostic[];
}

/** The result of narya/command.  Its diagnostics have no ranges. */
export type CommandResult = CommandFields & {
  /** The new holes of a solve: offsets in UTF-16 code units from the start of the solving term. */
  holes: { number: number; start: number; end: number }[];
};

/**
 * A command was parsed and executed; [range] is where it is in the document, from its first token
 * to the end of its last one, so that the comments after it are outside.
 */
export type ExecCommand = CommandFields & {
  eof: false;
  range: Range;
  holes: { number: number; range: Range }[];
};

/** The result of narya/exec. */
export type ExecResult =
  | { eof: true }
  /**
   * The next command did not parse; [start] is where it begins.  The error is placed where it
   * should be shown, which is not always where the parser noticed it.
   */
  | { eof: false; parseError: Diagnostic; start: Position; goals: Diagnostic[] }
  | ExecCommand;

/** The result of narya/undoTo. */
export interface UndoResult {
  instant: string;
  goals: Diagnostic[];
}

/** Where something was defined: in an imported file, or by the command that ran between two instants. */
export type Place = { uri: string; range: Range } | { instantBefore: string; instantAfter: string };

/**
 * Where a name was defined.  For a constructor or a field, [member] says which, and the places are
 * where the types that have it were defined: it is to be looked for from there on.
 */
export interface DefinitionResult {
  member: { kind: "constructor" | "field"; name: string } | null;
  places: Place[];
}

/** What kind of thing a constant is. */
export type SymbolKind = "data" | "record" | "function" | "axiom";

/**
 * A term that would solve a hole, its new holes written "?", and how it was found: what the goal's
 * type calls for, a variable of the context, a constructor of the goal's datatype, a match on a
 * variable of the context, or a constant in scope applied to holes.
 */
export interface Suggestion {
  kind: "intro" | "refl" | "constructor" | "context" | "field" | "recursive" | "match" | "complete" | "partial";
  term: string;
}
