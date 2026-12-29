#!/bin/sh
# Run the probe on a Narya file and print its results in a readable form, one line per command.
# Usage: ./probe.sh [--recheck-from K] FILE.ny [-- NARYA-OPTION...]
set -e
root="$(cd "$(dirname "$0")" && pwd)"
# Build and run from the server directory, but leave the working directory alone so that relative
# file paths still work.
if ! out="$(dune build --root "$root" 2>&1)"; then
  printf '%s\n' "$out" | grep -v "^Entering directory\|^Leaving directory" >&2
  exit 1
fi
"$root/_build/default/bin/probe.exe" "$@" | jq -r '
  if .event == "command" then
    "\(if .ok then "✓" else "✗" end) \(if .pass == 2 then "(replay) " else "" end)#\(.index) [\(.range[0])-\(.range[1])] t\(.instant_before)→\(.instant_after)  \(.text | split("\n")[0])"
    + ([.diagnostics[] | select(.severity != "info") | "\n     \(.severity): \(.message | split("\n") | join(" "))"] | join(""))
    + (if .output != "" then "\n     output: \(.output | split("\n") | map(select(. != "")) | join(" "))" else "" end)
    + (if (.holes | length) > 0 then "\n     holes: \(.holes | map("?\(.[0]) @\(.[1])") | join(", "))" else "" end)
  elif .event == "parse_error" then
    "✗ parse error at \(.at): \(.diagnostic.message)"
  elif .event == "eof" and .pass == 2 then
    "--- end of replay"
  elif .event == "eof" then
    "--- end of file"
  else empty end'
