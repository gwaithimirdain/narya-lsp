# Developing narya-lsp

## Layout

- `server/`: the language server, in OCaml. It uses Narya as a library. A coordinator process
  speaks LSP with the editor over stdin/stdout and starts one worker process, with one Narya
  session, for each file being processed.
- `vscode-narya/`: the VS Code extension, in TypeScript.

Besides document synchronization and diagnostics, the server answers custom requests:
`narya/exec`, `narya/command`, `narya/undoTo`, `narya/goals`, `narya/suggest`, `narya/search`
and `narya/restart`. They are described at the top of `server/lib/coordinator.ml`.

## Building

Requirements:

- OCaml 5.3;
- Narya's libraries in the current opam switch: `dune install` in a Narya checkout at the commit
  named in `server/narya-commit`;
- the `lsp` opam package;
- Node;
- `jq`, for `probe.sh`.

```sh
cd server && dune build && cd ..
cd vscode-narya && npm install && npm run compile && cd ..
```

To run the extension from the repository, without installing it:

```sh
code --disable-extensions --extensionDevelopmentPath="$PWD/vscode-narya" vscode-narya/test/
```

With the repository open in VS Code, `F5` does the same and attaches the debugger
(`.vscode/launch.json`). Run `npm run compile` or `npm run watch` in `vscode-narya` first.

The extension then uses the server built in `server/`. `narya.serverPath` names another one.

## Testing

`npm test` in `vscode-narya` runs all tests. Some drive the server over LSP; one processes every
example file and checks that it gives the errors listed in `src/test/examples.test.ts` and no
others. With a `narya` executable on the `PATH`, another checks that the server gives the same
errors as `narya` does when it loads each example.

`NARYA_LSP_SERVER=$PWD/bin/narya-lsp node --test out/test/*.test.js` runs the tests against the packaged
server.

## Packaging

A packaged extension is for one platform: it contains the server for it, as one executable with
Narya compiled in, which needs nothing that does not come with the system.

```sh
server/build-static.sh                    # Linux; writes vscode-narya/bin/narya-lsp
server/build-native.sh                    # macOS and Windows; the same, narya-lsp.exe on Windows
cd vscode-narya && npm run package        # writes narya-lsp-PLATFORM-VERSION.vsix
```

- On Linux the server is built in Docker, on Alpine (`server/static/Dockerfile`), and linked
  statically, so that it does not depend on the machine's C library.
- On macOS and Windows it is built on the machine itself. `build-native.sh` fetches Narya's source
  into `server/narya/` and builds its libraries from there, so Narya need not be installed; the
  opam packages it needs are listed in `server/opam-packages`. On Windows it needs the
  mingw-w64 OCaml that opam installs, and a shell (`opam exec -- sh server/build-native.sh`). While
  `server/narya/` is there, every build of the server uses it instead of an installed Narya.

`npm run package` packages for the machine it runs on; `node scripts/package.js TARGET` names
another platform (`linux-x64`, `darwin-arm64`, `darwin-x64`, `win32-x64`).

To change the Narya that is compiled in, change `server/narya-commit`.

## Continuous integration

`.github/workflows/build.yml` builds the server on each of the four platforms, checks that it
needs no library of its own, runs the tests against it there, and packages the extension. The
packages are artifacts of the run. Pushing a tag like `v0.0.1` also makes a release of that name
with the four packages attached.

The macOS and Windows builds have only ever been run there: nobody has yet used the extension on
those systems.

## Keeping in step with Narya

narya-lsp is built against one commit of Narya, named in `server/narya-commit`, and parts of it
follow Narya's own code: `server/lib/options.ml` is a copy of the options of `bin/narya.ml`,
`attempt` in `server/lib/session.ml` follows the `solve` command, the grammar follows
ProofGeneral's highlighting rules. When Narya changes, these can fall behind without any test
failing.

`server/narya-sync.py` compares the two. Given a checkout of Narya, it reports what is out of
step with its latest commit, which copied code has a changed original (with the change), and
which other files that narya-lsp follows have changed:

```sh
git -C ~/narya fetch upstream
server/narya-sync.py ~/narya --to upstream/master
```

`.github/workflows/narya-sync.yml` runs it every Monday, and also checks whether narya-lsp still
builds and passes its tests against the latest Narya. When narya-lsp is behind, it opens the
issue "narya-lsp is behind Narya" with the report, rewrites it when Narya moves again, and closes
it once narya-lsp has caught up. To be notified for certain, watch the repository, or name
yourself in the repository variable `NARYA_SYNC_ASSIGNEES`.

When something new in narya-lsp is written after a part of Narya, add that part to `COPIED` or
`FOLLOWED` in the script.

## Examples

`vscode-narya/test/` has the example files that the tests run on. Most are adapted from Narya's
own tests (`test/black`). They are not packaged with the extension.

| File | What it shows |
| --- | --- |
| `basic.ny` | A few commands, an `echo`, a type error, a hole, a notation |
| `nat.ny` | Datatypes, matching, induction, identity types that compute |
| `list.ny` | A parametrized datatype and proofs by induction |
| `vec.ny` | An indexed family and heterogeneous identity types |
| `match.ny` | Matching on several variables and on deep patterns, a missing case |
| `mutual.ny` | Mutual definitions with `and` |
| `sections.ny` | `let` and `let rec`, sections |
| `stream.ny` | Codata, copattern matching, corecursion, bisimulations |
| `sigma.ny` | Records, tuples, eta-conversion, symmetry of squares |
| `transport.ny` | HOTT: transport along an identification of types, `glue` |
| `gel.ny` | Parametricity, with a `narya-prog-args` line |
| `notations.ny` | User-defined notations |
| `holes.ny` | Definitions left as holes, for solve, split, suggestions and search |
| `imports.ny` | Importing `lib.ny` |
| `parse-errors.ny` | Parse errors |

## The probe

`server/probe.sh FILE.ny` processes a file and prints one line per command: its byte range, the
instants before and after it, its errors, output and holes.

- `--recheck-from K` undoes back to command K and processes again from there.
- Narya's options go after `--`: `probe.sh gel.ny -- -parametric`.

```text
✓ #0 [137-151] t0→1  axiom A : Type
✗ #4 [274-292] t3→3  def bad : A ≔ id
     error: term synthesized type   A → A but is being checked against type   A ...
✓ #5 [294-322] t3→4  def withhole : A → A ≔ ?
     holes: ?0 @321
```
