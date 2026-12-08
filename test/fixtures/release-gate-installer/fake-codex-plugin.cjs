// T-570 part C stand-in for an installed dist/codex-plugin.js: runs `codex` with each argument list in calls.json
// (beside this file), stops with the installer's could-not-finish error on any refusal, then prints the success
// line unless calls.json says otherwise. It never touches anything outside its scenario.
const { execFileSync } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const spec = JSON.parse(readFileSync(join(__dirname, "calls.json"), "utf-8"));
for (const a of spec.calls) {
  try {
    execFileSync("codex", a, { stdio: "pipe" });
  } catch {
    process.stderr.write("Storybloq plugin: Codex plugin installation could not finish. Install the Codex CLI, then retry storybloq-codex install.\n");
    process.exit(1);
  }
}
if (spec.success) process.stdout.write("Storybloq is installed in Codex. In a new local Codex task, ask: Open Storybloq for this project.\n");
