// Helpers for replacing a processed command by Narya's reformatted version of it, as ProofGeneral
// does with narya-reformat-commands.  No VS Code dependency, so that they can be tested with node.

/** A hole found in reformatted text, as a range of its `¿…ʔ` region. */
export interface MarkedHole {
  number: number;
  start: number;
  end: number;
}

/**
 * Narya prints each hole in a reformatted command as ⁇N¿…ʔ, with N its number.  Strip the ⁇N
 * labels and return where the holes are in the stripped text.  Unlabeled ¿…ʔ regions are text
 * written inside a hole and are left alone.
 */
export function parseHoleMarkers(marked: string): { text: string; holes: MarkedHole[] } {
  let text = "";
  const holes: MarkedHole[] = [];
  const open: (MarkedHole | undefined)[] = [];
  for (let i = 0; i < marked.length; ) {
    const label = /^⁇(\d+)¿/u.exec(marked.slice(i, i + 12));
    if (label) {
      const hole = { number: Number(label[1]), start: text.length, end: -1 };
      open.push(hole);
      text += "¿";
      i += label[0].length;
      continue;
    }
    const ch = marked[i];
    if (ch === "¿") open.push(undefined);
    else if (ch === "ʔ") {
      const hole = open.pop();
      if (hole) {
        hole.end = text.length + 1;
        holes.push(hole);
      }
    }
    text += ch;
    i++;
  }
  holes.sort((a, b) => a.start - b.start);
  return { text, holes };
}

/** The start of the indentation before [start] on its line. */
export function indentStart(text: string, start: number): number {
  let i = start;
  while (i > 0 && (text[i - 1] === " " || text[i - 1] === "\t")) i--;
  return i;
}
