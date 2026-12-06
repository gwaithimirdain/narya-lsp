// Links in the info panel that run a command of the extension, with arguments.  VS Code reads the
// arguments from the link's query, which it percent-decodes twice: once as part of the URI and
// once more itself.  An argument that contains a percent sign, like the URI of a file whose path
// has a space in it ("study%20narya"), would arrive changed.  So the arguments travel as
// base64url, which has nothing to decode.  No VS Code dependency, so that this can be tested
// with node.

/** The address of a link that runs [command] with [args]. */
export function commandLink(command: string, args: unknown[]): string {
  const packed = Buffer.from(JSON.stringify(args), "utf8").toString("base64url");
  return `command:${command}?${encodeURIComponent(JSON.stringify([packed]))}`;
}

/** The arguments that a command run by such a link was given. */
export function commandArgs<T extends unknown[]>(packed: string): T {
  return JSON.parse(Buffer.from(packed, "base64url").toString("utf8")) as T;
}
