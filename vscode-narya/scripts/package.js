// Package the extension for one platform, as a .vsix file that has the server for that platform
// in it: node scripts/package.js [TARGET], where TARGET is one of VS Code's names for a platform
// (linux-x64, darwin-arm64, darwin-x64, win32-x64) and is this machine's if it is left out.  The
// server has to be in bin/ already: see DEVELOPMENT.md.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const target = process.argv[2] || `${process.platform}-${process.arch}`;
const windows = target.startsWith("win32-");
const server = path.join(root, "bin", windows ? "narya-lsp.exe" : "narya-lsp");
// A server for another platform, left from an earlier build, would be packaged too.
const other = path.join(root, "bin", windows ? "narya-lsp" : "narya-lsp.exe");

if (!fs.existsSync(server)) {
  console.error(`No server at ${server}: build it first (see DEVELOPMENT.md).`);
  process.exit(1);
}
if (fs.existsSync(other)) {
  console.error(`${other} is the server of another platform: remove it first.`);
  process.exit(1);
}
fs.copyFileSync(path.join(root, "..", "LICENSE"), path.join(root, "LICENSE"));
execFileSync(process.execPath, [require.resolve("@vscode/vsce/vsce"), "package", "--target", target, "--allow-missing-repository"], {
  cwd: root,
  stdio: "inherit",
});
