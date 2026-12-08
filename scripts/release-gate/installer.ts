/**
 * T-570 slice 2 part C: the Codex installer's isolated row, an R11 sub-step.
 *
 * The INSTALLED `storybloq-codex install` (dist/codex-plugin.js in R11's
 * install, run under this node) runs in a scenario-owned environment
 * (scenarioEnv: PATH `<shim>:/usr/bin:/bin`, CODEX_HOME inside the scenario,
 * HOME the scenario home). `codex` on that PATH is a STUB inside the scenario
 * that accepts exactly the installer's three calls, in order, each with
 * `--json` (src/cli/codex-plugin-install.ts: exec("codex", ["plugin", ...args,
 * "--json"]) at :250ff):
 *   1. `plugin marketplace list --json` -> {"marketplaces": []} (:264-267 read
 *      an array and each m.name);
 *   2. `plugin marketplace add <home>/.storybloq/codex-plugin --json` (the root
 *      under realpath(home), :232-233, :248) -> {"marketplaceName":
 *      "storybloq-local"}, the shape of the existing fake runner
 *      (test/cli/codex-plugin-install.test.ts:72-73);
 *   3. `plugin add storybloq@storybloq-local --json` (namespace :23): the stub
 *      copies the marketplace's plugin directory (marketplace.json
 *      plugins[0].source.path) to `<CODEX_HOME>/plugins/cache/storybloq-local/
 *      storybloq/<version>/` and returns {pluginId, installedPath}, both
 *      required (:280-281); the installer then runs verifyFiles (:284).
 * Anything else exits 64. The real codex binary is never run, and no real
 * client directory is read or written.
 */
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { runInScenarioEnv, scenarioEnv, writeShim, type Scenario } from "./isolate.js";

export interface InstallerOutcome {
  readonly failures: string[];
  readonly incomplete: string[];
  readonly detail: string[];
}

const NAMESPACE = "storybloq-local";
export const INSTALLER_SUCCESS = "Storybloq is installed in Codex.";
export const INSTALLER_NO_CODEX = "Codex plugin installation could not finish.";

/** The stub's source: logs each call (argv, CODEX_HOME, HOME) as JSONL, then answers by its position in the sequence. */
export function codexStubSource(log: string, marketplaceRoot: string, codexHome: string, scenarioRoot: string): string {
  return `import { appendFileSync, cpSync, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
const LOG = ${JSON.stringify(log)};
const ROOT = ${JSON.stringify(marketplaceRoot)};
const HOME = ${JSON.stringify(codexHome)};
// H2: the ONE fixed boundary, the scenario root's real path as the GATE computed it when writing this stub.
const SCEN = ${JSON.stringify(scenarioRoot)};
const args = process.argv.slice(2);
const step = existsSync(LOG) ? readFileSync(LOG, "utf-8").split("\\n").filter((l) => l !== "").length : 0;
const entry = { args, codexHome: process.env.CODEX_HOME ?? null, home: process.env.HOME ?? null };
const refuse = (why) => {
  appendFileSync(LOG, JSON.stringify({ ...entry, refused: why }) + "\\n");
  process.stderr.write("codex stub: " + why + "\\n");
  process.exit(64);
};
// H1: every path built from the candidate's files is untrusted. Separator-aware real-path containment.
const within = (base, p) => {
  const rel = relative(realpathSync(base), p);
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
};
/** The real path of p's longest existing prefix, with the rest appended (nothing is created). */
const realPrefix = (p) => {
  let head = p;
  const rest = [];
  while (!existsSync(head)) {
    const parent = join(head, "..");
    if (parent === head) break;
    rest.unshift(head.slice(parent.length + 1));
    head = parent;
  }
  return join(existsSync(head) ? realpathSync(head) : head, ...rest);
};
/** H2: x is canonical (its real path is itself, so no component is a link) and strictly inside SCEN. */
const anchored = (x) => existsSync(x) && realpathSync(x) === x && within(SCEN, x);
const noLinks = (dir) => {
  for (const n of readdirSync(dir)) {
    const q = join(dir, n);
    const st = lstatSync(q);
    if (st.isSymbolicLink()) return false;
    if (st.isDirectory() && !noLinks(q)) return false;
  }
  return true;
};
const same = (want) => args.length === want.length && want.every((w, i) => args[i] === w);
if (step === 0) {
  if (!same(["plugin", "marketplace", "list", "--json"])) refuse("call 1 must be plugin marketplace list --json");
  appendFileSync(LOG, JSON.stringify(entry) + "\\n");
  process.stdout.write(JSON.stringify({ marketplaces: [] }) + "\\n");
} else if (step === 1) {
  if (!same(["plugin", "marketplace", "add", ROOT, "--json"])) refuse("call 2 must be plugin marketplace add " + ROOT + " --json");
  appendFileSync(LOG, JSON.stringify(entry) + "\\n");
  process.stdout.write(JSON.stringify({ marketplaceName: "${NAMESPACE}" }) + "\\n");
} else if (step === 2) {
  if (!same(["plugin", "add", "storybloq@${NAMESPACE}", "--json"])) refuse("call 3 must be plugin add storybloq@${NAMESPACE} --json");
  // H2: ROOT and HOME are checked against SCEN before anything under them is touched; every later base is one of them.
  if (realpathSync(SCEN) !== SCEN) refuse("the scenario root is not canonical");
  if (!anchored(ROOT)) refuse("the plugin root is not a canonical directory inside the scenario");
  if (!anchored(HOME)) refuse("CODEX_HOME is not a canonical directory inside the scenario");
  const marketFile = join(ROOT, ".agents", "plugins", "marketplace.json");
  if (lstatSync(marketFile).isSymbolicLink() || !within(ROOT, realpathSync(marketFile))) refuse("the marketplace file is not a regular file inside the plugin root");
  const market = JSON.parse(readFileSync(marketFile, "utf-8"));
  const sourcePath = market?.plugins?.[0]?.source?.path;
  if (typeof sourcePath !== "string") refuse("the marketplace names no plugin source path");
  const srcJoined = join(ROOT, sourcePath);
  if (!existsSync(srcJoined) || lstatSync(srcJoined).isSymbolicLink() || !within(ROOT, realpathSync(srcJoined)) || !lstatSync(srcJoined).isDirectory()) refuse("the plugin source is not a directory inside the plugin root");
  const src = realpathSync(srcJoined);
  if (!noLinks(src)) refuse("the plugin source contains a symlink");
  const version = JSON.parse(readFileSync(join(src, ".codex-plugin", "plugin.json"), "utf-8")).version;
  if (typeof version !== "string" || !/^[0-9A-Za-z][0-9A-Za-z.+-]*$/.test(version) || version.includes("..")) refuse("the plugin version is not a plain version string");
  const dest = join(HOME, "plugins", "cache", "${NAMESPACE}", "storybloq", version);
  if (!within(HOME, realPrefix(dest)) || existsSync(dest)) refuse("the plugin destination is not a new path inside CODEX_HOME");
  cpSync(src, dest, { recursive: true });
  appendFileSync(LOG, JSON.stringify({ ...entry, installedPath: dest }) + "\\n");
  process.stdout.write(JSON.stringify({ pluginId: "storybloq@${NAMESPACE}", installedPath: dest }) + "\\n");
} else refuse("no call is expected after the third");
`;
}

const inside = (s: Scenario, p: string): boolean => {
  if (!existsSync(p)) return false;
  const rel = relative(realpathSync(s.root), realpathSync(p));
  return rel !== "" && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
};

/** /usr/bin and /bin must carry no codex, so a missing stub can never fall through to a real one. */
export function systemCodex(): string[] {
  return ["/usr/bin/codex", "/bin/codex"].filter((p) => existsSync(p));
}

/**
 * The installer row. `installRoot` is R11's installed package; `version` the
 * candidate's. With `stub: false` (the fall-through row) no codex exists on the
 * PATH and the install must fail with the "could not finish" error.
 */
export function installerStep(s: Scenario, installRoot: string, version: string, opts: { stub?: boolean; timeoutMs?: number } = {}): InstallerOutcome {
  const failures: string[] = [];
  const incomplete: string[] = [];
  const detail: string[] = [];
  const stub = opts.stub !== false;
  const sys = systemCodex();
  if (sys.length > 0) return { failures, incomplete: [`installer: a system codex exists (${sys.join(", ")}), so a missing stub could fall through`], detail };
  const tag = stub ? "codex" : "codex-none";
  const shimDir = join(s.root, `${tag}-shim`);
  const codexHome = join(s.root, `${tag}-home`);
  mkdirSync(shimDir, { recursive: true });
  mkdirSync(codexHome, { recursive: true });
  const env = scenarioEnv(s, { shimDir, clientHome: codexHome });
  const home = realpathSync(env.HOME!);
  const root = join(home, ".storybloq", "codex-plugin");
  const log = join(s.root, `${tag}-stub.jsonl`);
  if (stub) {
    const target = join(s.root, "codex-stub.mjs");
    writeFileSync(target, codexStubSource(log, root, realpathSync(codexHome), realpathSync(s.root)));
    writeShim(s, shimDir, "codex", target, join(s.root, "codex-shim.jsonl"));
  }
  const entry = join(installRoot, "dist", "codex-plugin.js");
  const r = runInScenarioEnv(s, env, entry, ["install"], { cwd: s.root, timeoutMs: opts.timeoutMs ?? 120_000 });
  if (r.error || r.status === null) return { failures, incomplete: [`installer: storybloq-codex install did not exit (${String(r.error ?? r.signal)})`], detail };
  if (!stub) {
    if (r.status === 0) failures.push("installer fall-through: install succeeded with no codex on the PATH");
    else if (!r.stderr.includes(INSTALLER_NO_CODEX)) failures.push(`installer fall-through: exit ${r.status} without the "could not finish" error: ${r.stderr.trim().split("\n")[0] ?? ""}`);
    else detail.push(`installer fall-through: no codex on <shim>:/usr/bin:/bin, the install failed with "${INSTALLER_NO_CODEX}"`);
    return { failures, incomplete, detail };
  }
  if (r.status !== 0 || !r.stdout.includes(INSTALLER_SUCCESS)) {
    failures.push(`installer: exit ${r.status}: ${(r.stderr || r.stdout).trim().split("\n")[0] ?? ""}`);
    return { failures, incomplete, detail };
  }
  const calls = existsSync(log) ? readFileSync(log, "utf-8").split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { args: string[]; codexHome: string | null; home: string | null; refused?: string; installedPath?: string }) : [];
  const want = [["plugin", "marketplace", "list", "--json"], ["plugin", "marketplace", "add", root, "--json"], ["plugin", "add", `storybloq@${NAMESPACE}`, "--json"]];
  if (calls.length !== 3 || calls.some((c, i) => c.refused !== undefined || JSON.stringify(c.args) !== JSON.stringify(want[i]))) {
    failures.push(`installer: the codex calls were not exactly the three expected: ${JSON.stringify(calls.map((c) => c.args))}`);
    return { failures, incomplete, detail };
  }
  if (calls.some((c) => c.codexHome !== realpathSync(codexHome) || c.home !== env.HOME)) failures.push("installer: a codex call ran without the scenario's CODEX_HOME and HOME");
  const installed = calls[2]!.installedPath!;
  // H1: nothing is read from a rejected path.
  if (typeof installed !== "string" || !inside(s, installed) || !inside(s, root)) {
    failures.push("installer: the installed path or the marketplace root is outside the scenario");
    return { failures, incomplete, detail };
  }
  const regularInside = (p: string) => existsSync(p) && lstatSync(p).isFile() && inside(s, p);
  const manifestPath = join(installed, ".codex-plugin", "plugin.json");
  if (!regularInside(manifestPath)) {
    failures.push("installer: the installed plugin manifest is not a regular file inside the scenario");
    return { failures, incomplete, detail };
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf-8")) as { version?: unknown };
  if (manifest.version !== version) failures.push(`installer: the installed plugin manifest is version ${String(manifest.version)}, the candidate ${version}`);
  const skill = join("skills", "storybloq", "SKILL.md");
  if (!regularInside(join(installed, skill)) || !readFileSync(join(installed, skill)).equals(readFileSync(join(installRoot, skill)))) failures.push(`installer: the installed ${skill} differs from the installed package's`);
  if (failures.length === 0) detail.push(`installer: storybloq-codex install through the scenario's codex stub, exactly 3 calls, plugin ${version} installed inside the scenario, ${skill} byte-identical to the package's`);
  return { failures, incomplete, detail };
}
