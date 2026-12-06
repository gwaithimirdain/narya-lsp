#!/bin/sh
# Build the server on this machine, with the Narya commit named in narya-commit compiled in, and
# put it where the extension looks for the server that comes with it: vscode-narya/bin/narya-lsp
# (narya-lsp.exe on Windows).  This is how the server is built for macOS and Windows; for Linux
# use build-static.sh, whose executable does not depend on the machine's C library.
#
# Narya is fetched into narya/, beside this script, and built from there as part of this project
# (see vendored_dirs in dune): only its libraries are built, so that what its executable needs
# (lwt, lambda-term) does not have to be installed.  Needs OCaml 5.3, git, and the opam packages
# listed in opam-packages (opam install $(cat opam-packages)).  While narya/ is there, every build of the server
# uses it, not a Narya installed in the opam switch.
# Usage: ./build-native.sh [OUTPUT-DIRECTORY]
set -e
root="$(cd "$(dirname "$0")" && pwd)"
out="${1:-$root/../vscode-narya/bin}"
commit="$(cat "$root/narya-commit")"

# From here on, git and dune are given paths relative to this directory: on Windows they are
# native programs, which do not know the paths of the Cygwin shell that runs this script.
cd "$root"

# The checkout keeps its .git, because Narya reads its own commit from it to tag compiled files.
if [ ! -d narya/.git ]; then
  git init -q narya
  # As it is in the repository, whatever git does to line endings on this machine.
  git -C narya config core.autocrlf false
fi
if [ "$(git -C narya rev-parse -q --verify HEAD 2>/dev/null)" != "$commit" ]; then
  git -C narya fetch -q --depth 1 https://github.com/gwaithimirdain/narya.git "$commit"
  git -C narya checkout -q FETCH_HEAD
fi

case "${OS:-}$(uname -s)" in
  Windows_NT* | MINGW* | MSYS* | CYGWIN*) profile=static-mingw exe=narya-lsp.exe ;;
  *) profile=release exe=narya-lsp ;;
esac
# The probe as well, for the tests that use it.
dune build --root . --profile "$profile" bin/server.exe bin/probe.exe
mkdir -p "$out"
rm -f "$out/$exe"
cp _build/default/bin/server.exe "$out/$exe"
chmod u+w "$out/$exe"
strip "$out/$exe" 2>/dev/null || true
ls -l "$out/$exe"
