// What the editor offers on the text of a processed document, on top of the stepwise interaction:
// hover, the definition of a name and of its type, the other places a name is written, colours by
// what a name is, and actions on a hole.  All of it asks Narya about names in the scope after the
// processed commands, so it knows nothing of a document that has not been processed, nor of local
// variables: one that shadows a constant is taken for it.

import * as vscode from "vscode";
import { identifier, identifiers, memberKind, typeHead } from "./highlight";
import { SymbolKind } from "./protocol";
import { Session } from "./session";

const selector: vscode.DocumentSelector = { language: "narya" };

// The colours of names by what they are.  A theme colours these token types as it does in other
// languages; outside the processed region, and for everything else, the TextMate grammar applies.
const tokenTypes = ["type", "struct", "function", "variable", "enumMember", "property", "number"];
const tokenModifiers = ["readonly"];
export const legend = new vscode.SemanticTokensLegend(tokenTypes, tokenModifiers);
const ofSymbol: Record<SymbolKind, [string, number]> = { data: ["type", 0], record: ["struct", 0], function: ["function", 0], axiom: ["variable", 1] };
const ofMember = { constructor: "enumMember", field: "property", number: "number" } as const;

/** The name under the cursor, if it could be that of a constant. */
function nameAt(doc: vscode.TextDocument, position: vscode.Position): { word: string; range: vscode.Range } | undefined {
  const range = doc.getWordRangeAtPosition(position, identifier);
  return range && { word: doc.getText(range), range };
}

export function registerFeatures(context: vscode.ExtensionContext, sessionOf: (doc: vscode.TextDocument) => Session | undefined): { refresh: () => void } {
  const tokensChanged = new vscode.EventEmitter<void>();
  context.subscriptions.push(
    tokensChanged,

    vscode.languages.registerDefinitionProvider(selector, {
      provideDefinition(doc, position) {
        const session = sessionOf(doc);
        const name = nameAt(doc, position);
        if (!session || !name) return undefined;
        return session.definition(name.word).catch(() => undefined);
      },
    }),

    // The definition of the type of a constant: of the name at the head of its type.
    vscode.languages.registerTypeDefinitionProvider(selector, {
      async provideTypeDefinition(doc, position) {
        const session = sessionOf(doc);
        const name = nameAt(doc, position);
        if (!session || !name || memberKind(name.word)) return undefined;
        try {
          const type = (await session.server.typeOf(name.word))?.split("\n  : ")[1];
          const head = type && typeHead(type);
          return head ? await session.definition(head) : undefined;
        } catch {
          return undefined;
        }
      },
    }),

    // The type of a constant.  (The goal of a hole is shown by the hole's own decoration.)
    vscode.languages.registerHoverProvider(selector, {
      async provideHover(doc, position) {
        const session = sessionOf(doc);
        const name = nameAt(doc, position);
        // While a file is being processed, the answer would only come once that is over.
        if (!session || session.busy || !name || memberKind(name.word)) return undefined;
        const type = await session.server.typeOf(name.word).catch(() => null);
        return type ? new vscode.Hover(new vscode.MarkdownString().appendCodeblock(type, "narya"), name.range) : undefined;
      },
    }),

    // The other places where the name under the cursor is written, comments and strings apart.
    vscode.languages.registerDocumentHighlightProvider(selector, {
      provideDocumentHighlights(doc, position) {
        const name = nameAt(doc, position);
        if (!name) return undefined;
        return identifiers(doc.getText())
          .filter((i) => i.word === name.word)
          .map((i) => new vscode.DocumentHighlight(new vscode.Range(doc.positionAt(i.start), doc.positionAt(i.start + i.word.length))));
      },
    }),

    vscode.languages.registerDocumentSemanticTokensProvider(
      selector,
      {
        onDidChangeSemanticTokens: tokensChanged.event,
        async provideDocumentSemanticTokens(doc) {
          const builder = new vscode.SemanticTokensBuilder(legend);
          const session = sessionOf(doc);
          if (!session || session.frontier === 0) return builder.build();
          const symbols = await session.symbols().catch(() => ({}) as Record<string, SymbolKind>);
          // Only what has been processed: Narya has not seen the rest.
          const frontier = session.frontier;
          for (const { start, word } of identifiers(doc.getText(new vscode.Range(new vscode.Position(0, 0), doc.positionAt(frontier))))) {
            const member = memberKind(word);
            const symbol = Object.prototype.hasOwnProperty.call(symbols, word) ? ofSymbol[symbols[word]] : undefined;
            const [type, modifiers] = member ? [ofMember[member], 0] : (symbol ?? [undefined, 0]);
            if (!type) continue;
            const at = doc.positionAt(start);
            builder.push(at.line, at.character, word.length, tokenTypes.indexOf(type), modifiers);
          }
          return builder.build();
        },
      },
      legend,
    ),

    // What can be done with the hole under the cursor, in the lightbulb menu.
    vscode.languages.registerCodeActionsProvider(
      selector,
      {
        provideCodeActions(doc, range) {
          const session = sessionOf(doc);
          const hole = session?.holeAt(doc.offsetAt(range.start));
          if (!session || !hole) return undefined;
          const written = session.holeContents(hole) !== "";
          const action = (title: string, command: string) => {
            const a = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
            a.command = { title, command };
            return a;
          };
          return [
            action(written ? `Solve hole ?${hole.number} with the term written in it` : `Solve hole ?${hole.number} with a term…`, "narya.solve"),
            action(written ? `Split hole ?${hole.number} on the term written in it` : `Split hole ?${hole.number} on its goal`, "narya.split"),
            action(`Search for terms that solve hole ?${hole.number}`, "narya.search"),
            action(`Show the context and type of hole ?${hole.number}`, "narya.showHole"),
          ];
        },
      },
      { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] },
    ),
  );
  return { refresh: () => tokensChanged.fire() };
}
