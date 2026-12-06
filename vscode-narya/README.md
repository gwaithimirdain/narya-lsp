# Narya for VS Code (experimental)

A VS Code extension for the [Narya](https://github.com/gwaithimirdain/narya) proof assistant.

> **Experimental.** Expect major changes: Narya is changing quickly and the extension follows
> it. There are packages for Linux (x86-64), macOS (Apple silicon and Intel) and Windows
> (x86-64); only the Linux one has been used much so far.

## Features

- Errors as you write, with a panel for goals and messages
- Step-by-step processing and undo, as in ProofGeneral
- Holes: solve, split, and see the goal and context
- Suggestions for the hole under the cursor, each checked by Narya
- Search for terms that solve a hole, built from the definitions in scope
- Go to definition, types on hover, highlighting by meaning
- Unicode input (`\to` gives `→`) and reformatting

See the [manual](https://github.com/gwaithimirdain/narya-lsp/blob/main/MANUAL.md) for the keys, the settings and how each feature works.

## Installing

Narya is built into the extension, so there is nothing else to install.

1. Download the `.vsix` file for your platform (`linux-x64`, `darwin-arm64`, `darwin-x64` or
   `win32-x64`) from the
   [releases page](https://github.com/gwaithimirdain/narya-lsp/releases).
2. Run `code --install-extension narya-lsp-PLATFORM-VERSION.vsix`.
3. Open a `.ny` file.

Each version comes with one version of Narya, named in
[`server/narya-commit`](https://github.com/gwaithimirdain/narya-lsp/blob/main/server/narya-commit). To build from source, see
[DEVELOPMENT.md](https://github.com/gwaithimirdain/narya-lsp/blob/main/DEVELOPMENT.md).

## Licence

GPL-3.0-or-later. Problems and suggestions are welcome in the [issues](https://github.com/gwaithimirdain/narya-lsp/issues).
