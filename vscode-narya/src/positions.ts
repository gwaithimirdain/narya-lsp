// Converting between LSP positions and UTF-16 indexes into a text.  VS Code does this for an open
// document, but only for its current text; a response from the server is about the text as it was
// when the request was made.  No VS Code dependency, so that this can be tested with node.

import { Position } from "./protocol";

export interface PositionConverter {
  /** The index of a position; one past the end of its line, or of the text, is clamped. */
  offsetAt(position: Position): number;
  positionAt(offset: number): Position;
}

export function positionConverter(text: string): PositionConverter {
  const lineStarts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  return {
    offsetAt({ line, character }) {
      if (line >= lineStarts.length) return text.length;
      const end = line + 1 < lineStarts.length ? lineStarts[line + 1] - 1 : text.length;
      return Math.min(lineStarts[Math.max(line, 0)] + Math.max(character, 0), end);
    },
    positionAt(offset) {
      offset = Math.max(0, Math.min(offset, text.length));
      let line = 0;
      for (let lo = 0, hi = lineStarts.length - 1; lo <= hi; ) {
        const mid = (lo + hi) >> 1;
        if (lineStarts[mid] <= offset) {
          line = mid;
          lo = mid + 1;
        } else hi = mid - 1;
      }
      return { line, character: offset - lineStarts[line] };
    },
  };
}
