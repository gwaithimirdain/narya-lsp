#!/bin/sh
# Build the server as a statically linked executable for x86-64 Linux, in Docker (see
# static/Dockerfile), with the Narya commit named in narya-commit compiled in, and put it where
# the extension looks for the server that comes with it: vscode-narya/bin/narya-lsp.
# Usage: ./build-static.sh [OUTPUT-DIRECTORY]
set -e
root="$(cd "$(dirname "$0")" && pwd)"
out="${1:-$root/../vscode-narya/bin}"
mkdir -p "$out"
docker build -f "$root/static/Dockerfile" \
  --build-arg NARYA_COMMIT="$(cat "$root/narya-commit")" \
  --output "type=local,dest=$out" "$root"
ls -l "$out/narya-lsp"
