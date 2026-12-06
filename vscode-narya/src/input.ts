// An input method for Unicode symbols, like Emacs's TeX input method and Agda's: type a backslash
// and an abbreviation, such as \bN for ℕ or \to for →, and pick the symbol from the completion
// list.  The abbreviations follow Agda's where Agda has one.

import * as vscode from "vscode";

const table: Record<string, string> = {
  // Narya's own symbols
  to: "→", r: "→", "->": "→", mapsto: "↦", "|->": "↦", Mapsto: "⤇", "|=>": "⤇",
  ":=": "≔", coloneq: "≔", def: "≔", "::=": "⩴", "+=": "⩲", dots: "…", "...": "…",
  "??": "⁇", "?": "¿", "?)": "ʔ", "?(": "¿", glottal: "ʔ",
  "^(": "⁽", "^)": "⁾", "^e": "ᵉ", "^ee": "ᵉᵉ", "^eee": "ᵉᵉᵉ",
  // Arrows
  l: "←", "<-": "←", u: "↑", d: "↓", "<->": "↔", "=>": "⇒", "<=": "⇐", "<=>": "⇔", "==>": "⟹", leftrightarrow: "↔",
  rightarrow: "→", leftarrow: "←", uparrow: "↑", downarrow: "↓", Rightarrow: "⇒", Leftarrow: "⇐", hookrightarrow: "↪",
  // Blackboard bold and other number sets
  bN: "ℕ", bZ: "ℤ", bQ: "ℚ", bR: "ℝ", bC: "ℂ", bP: "ℙ", bH: "ℍ",
  bA: "𝔸", bB: "𝔹", bD: "𝔻", bE: "𝔼", bF: "𝔽", bG: "𝔾", bI: "𝕀", bJ: "𝕁", bK: "𝕂", bL: "𝕃", bM: "𝕄",
  bO: "𝕆", bS: "𝕊", bT: "𝕋", bU: "𝕌", bV: "𝕍", bW: "𝕎", bX: "𝕏", bY: "𝕐",
  ba: "𝕒", bb: "𝕓", bc: "𝕔", bd: "𝕕", be: "𝕖", bf: "𝕗", bg: "𝕘", bh: "𝕙", bi: "𝕚", bj: "𝕛", bk: "𝕜", bl: "𝕝",
  bm: "𝕞", bn: "𝕟", bo: "𝕠", bp: "𝕡", bq: "𝕢", br: "𝕣", bs: "𝕤", bt: "𝕥", bu: "𝕦", bv: "𝕧", bw: "𝕨", bx: "𝕩", by: "𝕪", bz: "𝕫",
  b0: "𝟘", b1: "𝟙", b2: "𝟚", b3: "𝟛", b4: "𝟜", b5: "𝟝", b6: "𝟞", b7: "𝟟", b8: "𝟠", b9: "𝟡",
  // Greek (TeX names and Agda's short forms)
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", zeta: "ζ", eta: "η", theta: "θ", iota: "ι", kappa: "κ",
  lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ", tau: "τ", upsilon: "υ", phi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  Ga: "α", Gb: "β", Gg: "γ", Gd: "δ", Ge: "ε", Gz: "ζ", Gh: "η", Gth: "θ", Gi: "ι", Gk: "κ", Gl: "λ", Gm: "μ", Gn: "ν",
  Gx: "ξ", Gp: "π", Gr: "ρ", Gs: "σ", Gt: "τ", Gu: "υ", Gf: "φ", Gc: "χ", Gps: "ψ", Go: "ω",
  GG: "Γ", GD: "Δ", GTH: "Θ", GL: "Λ", GX: "Ξ", GP: "Π", GS: "Σ", GF: "Φ", GPS: "Ψ", GO: "Ω",
  // Subscripts and superscripts
  _0: "₀", _1: "₁", _2: "₂", _3: "₃", _4: "₄", _5: "₅", _6: "₆", _7: "₇", _8: "₈", _9: "₉",
  "_+": "₊", "_-": "₋", "_=": "₌", "_(": "₍", "_)": "₎",
  _a: "ₐ", _e: "ₑ", _h: "ₕ", _i: "ᵢ", _j: "ⱼ", _k: "ₖ", _l: "ₗ", _m: "ₘ", _n: "ₙ", _o: "ₒ", _p: "ₚ", _r: "ᵣ", _s: "ₛ", _t: "ₜ", _u: "ᵤ", _v: "ᵥ", _x: "ₓ",
  "^0": "⁰", "^1": "¹", "^2": "²", "^3": "³", "^4": "⁴", "^5": "⁵", "^6": "⁶", "^7": "⁷", "^8": "⁸", "^9": "⁹",
  "^+": "⁺", "^-": "⁻", "^=": "⁼",
  "^a": "ᵃ", "^b": "ᵇ", "^c": "ᶜ", "^d": "ᵈ", "^f": "ᶠ", "^g": "ᵍ", "^h": "ʰ", "^i": "ⁱ", "^j": "ʲ", "^k": "ᵏ", "^l": "ˡ", "^m": "ᵐ",
  "^n": "ⁿ", "^o": "ᵒ", "^p": "ᵖ", "^r": "ʳ", "^s": "ˢ", "^t": "ᵗ", "^u": "ᵘ", "^v": "ᵛ", "^w": "ʷ", "^x": "ˣ", "^y": "ʸ", "^z": "ᶻ",
  // Brackets
  "<": "⟨", ">": "⟩", "<<": "⟪", ">>": "⟫", "[[": "⟦", "]]": "⟧", "{{": "⦃", "}}": "⦄", langle: "⟨", rangle: "⟩",
  lceil: "⌈", rceil: "⌉", lfloor: "⌊", rfloor: "⌋",
  // Logic and sets
  all: "∀", forall: "∀", ex: "∃", exists: "∃", nexists: "∄", neg: "¬", lnot: "¬", and: "∧", wedge: "∧", or: "∨", vee: "∨",
  bot: "⊥", top: "⊤", vdash: "⊢", "|-": "⊢", models: "⊨", "|=": "⊨", in: "∈", notin: "∉", ni: "∋", empty: "∅", emptyset: "∅",
  sub: "⊂", subseteq: "⊆", sup: "⊃", supseteq: "⊇", cup: "∪", cap: "∩", "|": "∣", "||": "∥", divides: "∣",
  // Relations and operators
  "==": "≡", equiv: "≡", ne: "≠", neq: "≠", "=/=": "≠", le: "≤", ge: "≥", leq: "≤", geq: "≥", ">=": "≥",
  sim: "∼", simeq: "≃", "~": "∼", "~-": "≃", "~=": "≅", cong: "≅", approx: "≈", "~~": "≈", ":": "∶",
  times: "×", x: "×", div: "÷", pm: "±", mp: "∓", circ: "∘", o: "∘", comp: "∘", cdot: "·", ".": "∙", bullet: "•", star: "⋆", ast: "∗",
  oplus: "⊕", otimes: "⊗", ominus: "⊖", odot: "⊙", sqcup: "⊔", sqcap: "⊓", sqrt: "√", "3sqrt": "∛",
  inf: "∞", infty: "∞", partial: "∂", nabla: "∇", int: "∫", sum: "∑", prod: "∏", ell: "ℓ", hbar: "ℏ", aleph: "ℵ",
  // Shapes
  square: "□", sq: "□", blacksquare: "■", diamond: "◇", Diamond: "◇", triangle: "△", triangleleft: "◁", triangleright: "▷",
  // Misc
  qed: "∎", box: "□", ldots: "…", cdots: "⋯", vdots: "⋮", ddots: "⋱", "'": "′", "''": "″", "'''": "‴", deg: "°", S: "§", P: "¶",
  ".=": "≐", ":=:": "≔", "=:": "≕", checkmark: "✓", check: "✓", cross: "✗",
};

const items = Object.entries(table).map(([name, symbol]) => {
  const item = new vscode.CompletionItem({ label: `\\${name}`, description: symbol }, vscode.CompletionItemKind.Text);
  item.insertText = symbol;
  item.filterText = `\\${name}`;
  item.detail = symbol;
  return item;
});

/** Completes `\abbreviation` before the cursor with the symbol it stands for. */
export function registerInputMethod(context: vscode.ExtensionContext) {
  context.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      { language: "narya" },
      {
        provideCompletionItems(document, position) {
          const line = document.lineAt(position.line).text.slice(0, position.character);
          const backslash = line.lastIndexOf("\\");
          if (backslash < 0 || /\s/.test(line.slice(backslash))) return undefined;
          const range = new vscode.Range(position.line, backslash, position.line, position.character);
          return items.map((item) => {
            const copy = new vscode.CompletionItem(item.label, item.kind);
            copy.insertText = item.insertText;
            copy.filterText = item.filterText;
            copy.detail = item.detail;
            copy.range = range;
            return copy;
          });
        },
      },
      "\\",
    ),
  );
}
