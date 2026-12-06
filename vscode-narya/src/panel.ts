// The info panel beside the editor, like Agda's: the response to the last action, what the
// processed commands reported, and the current goals.

import * as vscode from "vscode";
import { esc, goal, message, term } from "./highlight";
import { commandLink } from "./links";
import { Suggestion } from "./protocol";
import { ErrorEntry, HistoryEntry, Message, Response } from "./session";

export interface PanelState {
  response?: Response;
  busy: boolean;
  processed: number;
  /** What the processed commands reported; left out while Narya is working. */
  history?: HistoryEntry[];
  /** The errors of the processed commands that failed; left out while Narya is working. */
  errors?: ErrorEntry[];
  /** The document all this is about. */
  uri?: string;
  /** The name of the hole the cursor is in, such as "?0". */
  currentHole?: string;
  /** Terms that would solve that hole; left out while they are being looked for. */
  suggestions?: Suggestion[];
  /** What a search for terms that solve that hole found, if one was made. */
  search?: Suggestion[];
}

export class InfoPanel {
  private panel?: vscode.WebviewPanel;
  private state?: PanelState;
  private shown?: string;

  show(preserveFocus = true) {
    if (this.panel) {
      this.panel.reveal(undefined, preserveFocus);
      return;
    }
    this.panel = vscode.window.createWebviewPanel(
      "narya.info",
      "Narya",
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus },
      // The names in the list of messages are links that run this command.
      { enableScripts: false, enableCommandUris: [revealCommand, revealCommandStart, solveWithCommand], retainContextWhenHidden: true },
    );
    this.panel.onDidDispose(() => {
      this.panel = undefined;
      this.shown = undefined;
    });
    this.render();
  }

  update(state: PanelState) {
    this.state = state;
    this.render();
  }

  private render() {
    if (!this.panel) return;
    // Setting the same page again would close a list the user has opened.
    const page = html(this.state);
    if (page === this.shown) return;
    this.shown = page;
    this.panel.webview.html = page;
  }

  dispose() {
    this.panel?.dispose();
  }
}

/** The command that shows where a processed command defines a name: (uri, index, name). */
export const revealCommand = "narya.revealDefinition";

export function messageHtml(m: Message, link?: (name: string) => string | undefined) {
  const code = m.code ? `<span class="code">${esc(m.code)}</span>` : "";
  return `<div class="msg ${esc(m.severity)}"><span class="sev">${esc(m.severity)}${code}</span><pre>${message(m.message, link)}</pre></div>`;
}

/** The command that shows a processed command in the editor: (uri, index). */
export const revealCommandStart = "narya.revealCommand";

/** A closed list of the errors of the processed commands, which a click opens. */
export function errorsHtml(errors: ErrorEntry[], uri?: string): string {
  if (errors.length === 0) return "";
  const total = errors.reduce((n, e) => n + e.messages.length, 0);
  const entries = errors
    .map((e) => {
      const line = `line ${e.line}`;
      const where = uri ? `<a href="${esc(commandLink(revealCommandStart, [uri, e.index]))}">${line}</a>` : line;
      return `<div class="entry"><div class="where">${where}</div>${e.messages.map((m) => messageHtml(m)).join("")}</div>`;
    })
    .join("");
  return `<details class="history"><summary>Errors <span class="count error">${total}</span></summary>${entries}</details>`;
}

const outputHtml = (output: string) => `<pre class="output">${term(output.trimEnd())}</pre>`;

/** A closed list of what the processed commands reported, which a click opens. */
export function historyHtml(history: HistoryEntry[], uri?: string): string {
  if (history.length === 0) return "";
  const count = (severity: string) => history.reduce((n, e) => n + e.messages.filter((m) => m.severity === severity).length, 0);
  const total = history.reduce((n, e) => n + e.messages.length, 0);
  const counts = ["error", "warning", "hint"]
    .map((s) => [s, count(s)] as const)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `<span class="count ${s}">${n} ${s}${n === 1 ? "" : "s"}</span>`)
    .join("");
  const entries = history
    .map(
      (e) =>
        `<div class="entry">` +
        e.messages
          .map((m) => messageHtml(m, (name) => (uri ? commandLink(revealCommand, [uri, e.index, name]) : undefined)))
          .join("") +
        (e.output.trim() !== "" ? outputHtml(e.output) : "") +
        `</div>`,
    )
    .join("");
  return `<details class="history"><summary>Messages <span class="count">${total}</span>${counts}</summary>${entries}</details>`;
}

/** The goals, with the one of the hole the cursor is in first, under a heading of its own. */
export function goalsHtml(goals: Message[], currentHole?: string): string {
  const current = currentHole === undefined ? undefined : goals.find((g) => g.hole === currentHole);
  const one = (g: Message) => `<pre class="goal${g === current ? " current" : ""}">${goal(g.message)}</pre>`;
  const others = goals.filter((g) => g !== current);
  // Only the goal of the hole the cursor is in is shown: the rest wait in a closed list.
  return (
    (current ? `<h3>Goal at the cursor</h3>${one(current)}` : "") +
    (others.length > 0
      ? `<details class="history"><summary>${current ? "Other goals" : "Goals"} <span class="count">${others.length}</span></summary><div class="entry">${others.map(one).join("")}</div></details>`
      : `<p class="muted">${current ? "No other open holes." : "No open holes."}</p>`)
  );
}

/** The command that solves a hole with a suggested term: (uri, the hole's name, term). */
export const solveWithCommand = "narya.solveWith";

/** A list of terms that would solve a hole; a click on one solves the hole with it. */
function termsHtml(hole: string, suggestions: Suggestion[], uri?: string, labelled = true): string {
  const one = (s: Suggestion) => {
    const shown = `<pre>${term(s.term)}</pre>`;
    const link = uri ? `<a title="Solve ${esc(hole)} with this term" href="${commandLink(solveWithCommand, [uri, hole, s.term])}">${shown}</a>` : shown;
    return `<div class="suggestion">${labelled ? `<span class="kind">${esc(s.kind)}</span>` : ""}${link}</div>`;
  };
  return suggestions.map(one).join("");
}

/** What the goal and the context of the hole the cursor is in suggest. */
export function suggestionsHtml(hole: string, suggestions?: Suggestion[], uri?: string): string {
  const heading = `<h3>Suggestions for ${esc(hole)}</h3>`;
  if (!suggestions) return `${heading}<p class="muted">Looking at the goal…</p>`;
  if (suggestions.length === 0) return `${heading}<p class="muted">The goal and the context suggest nothing.</p>`;
  return `${heading}${termsHtml(hole, suggestions, uri)}<p class="muted">Each of these was checked against the goal. Click one to solve the hole with it.</p>`;
}

/** What a search through the constants in scope found: complete terms first, then ones with holes. */
export function searchHtml(hole: string, found?: Suggestion[], uri?: string): string {
  if (!found) return `<p class="muted">To search the constants in scope as well, use "Search for terms" in the lightbulb on the hole (<kbd>Ctrl+C Ctrl+A</kbd>).</p>`;
  const heading = `<h3>Search results for ${esc(hole)}</h3>`;
  if (found.length === 0) return `${heading}<p class="muted">The search found nothing that fits this goal.</p>`;
  const complete = found.filter((s) => s.kind === "complete");
  const rest = found.filter((s) => s.kind !== "complete");
  return (
    heading +
    (complete.length > 0 ? `<p class="muted">Complete terms:</p>${termsHtml(hole, complete, uri, false)}` : "") +
    (rest.length > 0 ? `<p class="muted">Terms that leave holes:</p>${termsHtml(hole, rest, uri, false)}` : "")
  );
}

export function html(state?: PanelState): string {
  const r = state?.response;
  let body: string;
  if (!r) {
    body = `<p class="muted">Process the next command with <kbd>Ctrl+C Ctrl+N</kbd>.</p>`;
  } else {
    // Goals of holes created by the command are listed under Goals, so don't repeat them here.
    const messages = r.messages.filter((m) => m.hole === undefined);
    body =
      (r.title !== "" ? `<h2 class="${r.ok ? "ok" : "fail"}">${esc(r.title)}</h2>` : "") +
      messages.map((m) => messageHtml(m)).join("") +
      (r.output.trim() !== "" ? `<h3>Output</h3>${outputHtml(r.output)}` : "") +
      errorsHtml(state?.errors ?? [], state?.uri) +
      historyHtml(state?.history ?? [], state?.uri) +
      goalsHtml(r.goals, state?.currentHole) +
      (state?.currentHole !== undefined && !state.busy
        ? suggestionsHtml(state.currentHole, state.suggestions, state.uri) + searchHtml(state.currentHole, state.search, state.uri)
        : "");
  }
  const status = state?.busy ? `<p class="muted">Working…</p>` : "";
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  body { font-family: var(--vscode-font-family); font-size: var(--vscode-font-size); padding: 0 12px; }
  pre { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); white-space: pre-wrap; margin: 4px 0; }
  h2 { font-size: 1.1em; font-family: var(--vscode-editor-font-family); border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 4px; }
  h2.fail { color: var(--vscode-errorForeground); }
  h3 { font-size: 0.85em; text-transform: uppercase; letter-spacing: 0.05em; color: var(--vscode-descriptionForeground); margin: 16px 0 4px; }
  .msg { display: flex; gap: 8px; align-items: baseline; margin: 4px 0; }
  .sev { font-size: 0.8em; text-transform: uppercase; min-width: 4.5em; font-weight: bold; color: var(--vscode-descriptionForeground); display: flex; flex-direction: column; }
  .code { font-family: var(--vscode-editor-font-family); text-transform: none; font-weight: normal; opacity: 0.8; }
  .error, .bug { --sev: var(--vscode-editorError-foreground); }
  .warning { --sev: var(--vscode-editorWarning-foreground); }
  .info { --sev: var(--vscode-editorInfo-foreground); }
  .hint { --sev: var(--vscode-charts-green); }
  .msg .sev, .count { color: var(--sev, var(--vscode-descriptionForeground)); }
  .goal, .output { background: var(--vscode-textBlockQuote-background); border-left: 3px solid var(--vscode-textBlockQuote-border); padding: 6px 8px; margin: 6px 0; }
  .goal.current { border-left-color: var(--vscode-focusBorder); }
  .suggestion { display: flex; gap: 8px; align-items: baseline; margin: 2px 0; }
  .suggestion .kind { font-size: 0.8em; min-width: 6.5em; color: var(--vscode-descriptionForeground); }
  .suggestion a:hover { background: var(--vscode-list-hoverBackground); text-decoration: none; }
  .muted { color: var(--vscode-descriptionForeground); }
  kbd { font-family: var(--vscode-editor-font-family); border: 1px solid var(--vscode-panel-border); border-radius: 3px; padding: 0 4px; }
  details.history { margin: 16px 0 4px; border: 1px solid var(--vscode-panel-border); border-radius: 4px; }
  details.history > summary { cursor: pointer; padding: 5px 8px; user-select: none; }
  details.history > summary:hover { background: var(--vscode-list-hoverBackground); }
  .count { font-size: 0.85em; margin-left: 10px; }
  .entry { padding: 0 8px; }
  .entry .where { font-size: 0.85em; margin-top: 4px; }
  .entry:first-of-type { border-top: 1px solid var(--vscode-panel-border); padding-top: 4px; }
  .entry:last-of-type { padding-bottom: 4px; }
  .t-builtin { color: var(--vscode-debugTokenExpression-boolean); }
  .t-constructor { color: var(--vscode-debugTokenExpression-string); }
  .t-number { color: var(--vscode-debugTokenExpression-number); }
  .t-field, .t-variable { color: var(--vscode-symbolIcon-fieldForeground); }
  .t-name { color: var(--vscode-symbolIcon-functionForeground); }
  .t-hole { color: var(--vscode-editorError-foreground); }
  a { color: inherit; text-decoration: none; cursor: pointer; }
  a:hover { text-decoration: underline; }
  .t-heading, .t-rule { color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>${status}${body}</body>
</html>`;
}
