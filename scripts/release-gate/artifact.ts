/**
 * T-570 gate change (3), plan v5 II.2 rows R11 (pack) and R14 (registry): the
 * probes of the artifact users actually install.
 *
 * R11 packs the candidate with npm's own pack (`--ignore-scripts`), checks the
 * packed paths (required present, forbidden absent), verifies name, version
 * and the sha512 digest separately (npm's integrity AND a hash of the tarball
 * bytes), installs the tarball into an isolated prefix with its production
 * dependencies (optional ones included), and probes the INSTALLED package:
 * each bin's link and smoke, the MCP inventory and payload (R9's check against
 * the installed bin), the skill payload bytes against the candidate's, and
 * `scripts/test-local-board.mjs` (test:board-package) pointed at the install.
 *
 * NO NETWORK in R11. Every npm process runs with npm_config_offline=true and a
 * SCENARIO npm cache that is an APFS copy-on-write clone (`cp -c`) of the
 * user's cache: npm writes index entries into the cache it installs from
 * (measured: an offline install from ~/.npm added index-v5 entries), so the
 * real cache is only ever the clone's SOURCE. A dependency the cache lacks
 * fails the install, which is INCOMPLETE ("missing prerequisite"), never a
 * fetch. A COLD cache therefore makes R11 INCOMPLETE: warm it once with
 * `npm ci` in the candidate checkout (which fills ~/.npm with every
 * dependency at the locked versions), then rerun the gate. The clone needs
 * the cache and the temp directory on one APFS volume; otherwise INCOMPLETE. Dependency install scripts are not run (`--ignore-scripts`):
 * running third-party code is not the gate's job; the per-bin smoke shows the
 * install works without them. DISCLOSED.
 *
 * R14 (the registry phase) is written against an injected `RegistryFetcher`.
 * `liveRegistryFetcher` refuses to construct without an explicit
 * `allowNetwork: "registry"`; only the registry phase, on the owner's word,
 * passes it. Nothing here publishes.
 *
 * One exit rule everywhere (didNotExit / exitProblem from rows.ts); every
 * subprocess runs in the scenario's allowlisted environment with an explicit
 * binary (this node, npm's own npm-cli.js, /bin/cp); no npx.
 */
import { installerStep } from "./installer.js";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { rowsFor, type GateReport, type RowResult } from "./contract.js";
import { fileHashes, runInScenario, type Scenario } from "./isolate.js";
import { exitProblem, liveMcpProbe, rowMcp, type Deps, type ExecResult } from "./rows.js";

/** npm's own CLI beside this node (nvm and the official installers lay it out so). */
export const NPM_CLI = resolve(dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
export const CP = "/bin/cp";

/** Paths the packed artifact must carry. */
export const REQUIRED_PACK_PATHS: readonly string[] = [
  "package.json", "LICENSE", "NOTICE", "README.md",
  "dist/cli.js", "dist/presence.js", "dist/codex-plugin.js", "dist/mcp.js", "dist/index.js", "dist/board/server.js",
  "src/skill/SKILL.md", "skills/storybloq/SKILL.md",
  ".codex-plugin/plugin.json", ".codex-plugin/mcp.json",
  "plugins/storybloq/.claude-plugin/plugin.json", "plugins/storybloq/hooks/hooks.json",
];

/** The skill payload directories compared byte for byte, installed against candidate. */
export const SKILL_PAYLOAD_DIRS: readonly string[] = ["src/skill", "skills/storybloq"];

/** The bins the package must expose, and the file each must point at. */
export const EXPECTED_BINS: Readonly<Record<string, string>> = {
  storybloq: "dist/cli.js",
  "storybloq-presence": "dist/presence.js",
  "storybloq-codex": "dist/codex-plugin.js",
};

/** Why a packed path is forbidden, or null when it may ship. */
export function forbiddenReason(path: string): string | null {
  const base = basename(path);
  for (const dir of ["test/", ".story/", ".eval-dist/", "node_modules/", "coverage/", "scripts/"]) if (path.startsWith(dir)) return `under ${dir}`;
  if (path.startsWith("src/") && !path.startsWith("src/skill/")) return "src/ beyond src/skill/";
  if (base === ".env" || base.startsWith(".env.")) return "an environment file";
  if (base === ".npmrc") return "an npm config file";
  if (/\.test\.[cm]?[jt]sx?$/.test(base)) return "a test file";
  return null;
}

export interface PackEntry {
  readonly name: string;
  readonly version: string;
  readonly integrity: string;
  readonly filename: string;
  readonly files: readonly { readonly path: string }[];
}

/** `sha512-<base64>` of the bytes: the npm integrity form. */
export const sha512Integrity = (bytes: Buffer): string => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;

/**
 * The pure pack check: one entry; name and version as expected; npm's
 * integrity is sha512 AND equals the hash of the tarball bytes computed here;
 * every required path present; no forbidden path.
 */
export function checkPack(entries: unknown, tarball: Buffer | null, expected: { name: string; version: string; required?: readonly string[] }): { failures: string[]; detail: string[]; digest: string | null } {
  const failures: string[] = [];
  const detail: string[] = [];
  if (!Array.isArray(entries) || entries.length !== 1) return { failures: [`npm pack --json gave ${Array.isArray(entries) ? entries.length : "no"} entries, not 1`], detail, digest: null };
  const e = entries[0] as PackEntry;
  if (e.name !== expected.name) failures.push(`packed name ${String(e.name)}, not ${expected.name}`);
  if (e.version !== expected.version) failures.push(`packed version ${String(e.version)}, not ${expected.version}`);
  const paths = new Set((Array.isArray(e.files) ? e.files : []).map((f) => f.path));
  for (const req of expected.required ?? REQUIRED_PACK_PATHS) if (!paths.has(req)) failures.push(`required path missing: ${req}`);
  for (const p of [...paths].sort()) {
    const why = forbiddenReason(p);
    if (why !== null) failures.push(`forbidden path packed: ${p} (${why})`);
  }
  let digest: string | null = null;
  if (typeof e.integrity !== "string" || !e.integrity.startsWith("sha512-")) failures.push(`npm's integrity is not sha512: ${String(e.integrity)}`);
  else if (tarball === null) failures.push("the tarball file is missing after pack");
  else {
    const computed = sha512Integrity(tarball);
    if (computed !== e.integrity) failures.push("the tarball's sha512 differs from npm's integrity");
    else digest = computed;
  }
  detail.push(`${e.name}@${e.version}, ${paths.size} files${digest ? `, ${digest.slice(0, 27)}...` : ""}`);
  return { failures, detail, digest };
}

const asExec = (r: ReturnType<typeof spawnSync>): ExecResult => ({
  status: r.status,
  stdout: String(r.stdout ?? ""),
  stderr: String(r.stderr ?? ""),
  ...(r.error ? { error: `${(r.error as NodeJS.ErrnoException).code ?? r.error.name}: ${r.error.message}` } : {}),
});

const tail = (text: string, n = 3) => text.trim().split("\n").filter(Boolean).slice(-n);

/** The fixed npm variables of every artifact step (the module's own, not row-allowlist entries). */
export function npmEnv(s: Scenario): Record<string, string> {
  // npm refuses one file as both user and global config, so two empty files.
  const [user, global] = [join(s.root, "npmrc-user"), join(s.root, "npmrc-global")];
  for (const f of [user, global]) if (!existsSync(f)) writeFileSync(f, "");
  return {
    npm_config_cache: join(s.root, "npm-cache"),
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_logs_dir: join(s.root, "npm-logs"),
    npm_config_userconfig: user,
    npm_config_globalconfig: global,
  };
}

/** Runs npm's own CLI with this node in the scenario, offline. */
export function runNpm(s: Scenario, args: readonly string[], cwd: string, timeoutMs = 600_000): ExecResult {
  return asExec(spawnSync(process.execPath, [NPM_CLI, ...args], { cwd, env: { ...s.env, ...npmEnv(s) }, encoding: "utf-8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 }));
}

export type Step = { ok: true; detail: string[] } | { ok: false; status: "FAIL" | "INCOMPLETE"; detail: string[] };
const fail = (status: "FAIL" | "INCOMPLETE", ...detail: string[]): Step => ({ ok: false, status, detail });

/**
 * Seeds the scenario's npm cache as a copy-on-write clone of `source` (by
 * default the user's cache), so nothing is written to the source. A missing
 * source or a failed clone is INCOMPLETE.
 */
export function seedNpmCache(s: Scenario, source = join(process.env.npm_config_cache ?? join(homedir(), ".npm"), "_cacache")): Step {
  if (!existsSync(source)) return fail("INCOMPLETE", `missing prerequisite: no npm cache at ${source} (run npm ci once)`);
  const dest = join(s.root, "npm-cache");
  mkdirSync(dest, { recursive: true });
  const r = asExec(spawnSync(CP, ["-cR", source, join(dest, "_cacache")], { env: { ...s.env }, encoding: "utf-8", timeout: 600_000 }));
  const p = exitProblem("cp -c (the npm cache clone)", r);
  return p === null ? { ok: true, detail: ["npm cache: a copy-on-write clone of the user's cache (the source is never written)"] } : fail("INCOMPLETE", p.reason, ...tail(r.stderr));
}

/** `npm pack` of `pkgDir` into the scenario, then checkPack. */
export function packCandidate(s: Scenario, pkgDir: string, expected: { name: string; version: string; required?: readonly string[] }): Step & { tarball?: string; digest?: string } {
  if (!existsSync(NPM_CLI)) return fail("INCOMPLETE", `missing prerequisite: npm's CLI at ${NPM_CLI}`);
  const out = join(s.root, "pack");
  mkdirSync(out, { recursive: true });
  const r = runNpm(s, ["pack", "--json", "--ignore-scripts", "--pack-destination", out], pkgDir);
  const p = exitProblem("npm pack", r);
  if (p !== null) return fail(p.status, p.reason, ...tail(r.stderr));
  let entries: unknown;
  try {
    entries = JSON.parse(r.stdout);
  } catch {
    return fail("INCOMPLETE", "npm pack --json output is not JSON", ...tail(r.stdout));
  }
  const filename = Array.isArray(entries) && entries.length === 1 ? String((entries[0] as PackEntry).filename) : "";
  const tarball = filename ? join(out, filename) : "";
  const bytes = tarball && existsSync(tarball) ? readFileSync(tarball) : null;
  const check = checkPack(entries, bytes, expected);
  if (check.failures.length > 0) return fail("FAIL", ...check.failures, ...check.detail);
  return { ok: true, detail: check.detail, tarball, digest: check.digest! };
}

/** Installs a tarball into the scenario's prefix with its production dependencies, offline. Returns the installed package root. */
export function installTarball(s: Scenario, tarball: string, name: string, version: string): Step & { root?: string; prefix?: string } {
  const prefix = join(s.root, "prefix");
  mkdirSync(prefix, { recursive: true });
  const r = runNpm(s, ["install", "--prefix", prefix, "--omit=dev", "--ignore-scripts", "--no-package-lock", "--no-save", tarball], prefix);
  const p = exitProblem("npm install (offline, isolated prefix)", r);
  if (p !== null) {
    // Offline: a dependency the cloned cache lacks surfaces as ENOTCACHED; that is a missing prerequisite, not a defect of the artifact.
    const notCached = /ENOTCACHED|only-if-cached/.test(r.stderr);
    return fail(notCached ? "INCOMPLETE" : p.status, notCached ? "missing prerequisite: a dependency is not in the npm cache (offline install refused; never fetched)" : p.reason, ...tail(r.stderr, 4));
  }
  const root = join(prefix, "node_modules", ...name.split("/"));
  const pkgText = existsSync(join(root, "package.json")) ? readFileSync(join(root, "package.json"), "utf-8") : null;
  const pkg = pkgText === null ? null : (JSON.parse(pkgText) as { name?: string; version?: string });
  if (pkg?.name !== name || pkg?.version !== version) return fail("FAIL", `installed package reads ${String(pkg?.name)}@${String(pkg?.version)}, not ${name}@${version}`);
  return { ok: true, detail: [`installed ${name}@${version} into an isolated prefix (production dependencies, offline)`], root, prefix };
}

/** Each expected bin is declared in the installed package.json and linked in .bin to the right file. */
export function checkBins(root: string, prefix: string, expected: Readonly<Record<string, string>> = EXPECTED_BINS): string[] {
  const failures: string[] = [];
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as { bin?: Record<string, string> };
  for (const [bin, file] of Object.entries(expected)) {
    const declared = pkg.bin?.[bin]?.replace(/^\.\//, "");
    if (declared !== file) failures.push(`bin ${bin}: package.json declares ${String(declared)}, not ${file}`);
    const link = join(prefix, "node_modules", ".bin", bin);
    let target: string | null = null;
    try {
      readlinkSync(link);
      target = realpathSync(link);
    } catch {
      target = null;
    }
    if (target === null) failures.push(`bin ${bin}: no link in node_modules/.bin`);
    else if (target !== realpathSync(join(root, file))) failures.push(`bin ${bin}: links to ${target}, not ${file}`);
  }
  return failures;
}

/** A PreToolUse payload for the presence hook, in a directory with no board. */
export const PRESENCE_PAYLOAD = (cwd: string) => JSON.stringify({ hook_event_name: "PreToolUse", session_id: "release-gate-probe", cwd, tool_name: "Read", tool_input: { file_path: "README.md" } });

/** Per-bin smoke against the installed package (plan S3). */
export function smokeBins(s: Scenario, root: string, version: string): { failures: string[]; incomplete: string[]; detail: string[] } {
  const failures: string[] = [];
  const incomplete: string[] = [];
  const detail: string[] = [];
  const file = (f: string) => (f === "FAIL" ? failures : incomplete);
  const cwd = join(s.root, "smoke");
  mkdirSync(cwd, { recursive: true });
  const v = runInScenario(s, join(root, EXPECTED_BINS.storybloq!), ["--version"], { cwd, timeoutMs: 60_000 });
  const vp = exitProblem("storybloq --version", asExec(v));
  const printed = String(v.stdout ?? "").trim().split("\n").at(-1) ?? "";
  if (vp !== null) file(vp.status).push(`${vp.reason} (printed ${JSON.stringify(printed)})`);
  else if (printed !== version) failures.push(`storybloq --version prints ${JSON.stringify(printed)}, not ${version}`);
  else detail.push(`storybloq --version: ${printed}`);
  const c = runInScenario(s, join(root, EXPECTED_BINS["storybloq-codex"]!), ["--help"], { cwd, timeoutMs: 60_000 });
  const cp = exitProblem("storybloq-codex --help", asExec(c));
  if (cp !== null) file(cp.status).push(cp.reason);
  else detail.push("storybloq-codex --help: exit 0");
  const t0 = Date.now();
  const pr = runInScenario(s, join(root, EXPECTED_BINS["storybloq-presence"]!), [], { cwd, input: PRESENCE_PAYLOAD(cwd), timeoutMs: 10_000 });
  const pp = exitProblem("storybloq-presence (fixture payload, stdin closed, 10 s bound)", asExec(pr));
  if (pp !== null) file(pp.status).push(pp.reason);
  else detail.push(`storybloq-presence: exit 0 in ${Date.now() - t0} ms`);
  detail.push("the codex installer itself is not run (it writes a client's config; owed to an explicitly isolated row)");
  return { failures, incomplete, detail };
}

/** The installed skill payload equals the candidate's, byte for byte, file for file. */
export function compareSkillPayload(candidateDir: string, installedRoot: string, dirs: readonly string[] = SKILL_PAYLOAD_DIRS): string[] {
  const failures: string[] = [];
  for (const d of dirs) {
    const want = existsSync(join(candidateDir, d)) ? fileHashes(join(candidateDir, d)) : null;
    const got = existsSync(join(installedRoot, d)) ? fileHashes(join(installedRoot, d)) : null;
    if (want === null || got === null) {
      failures.push(`skill payload ${d}: ${want === null ? "missing in the candidate" : "missing in the install"}`);
      continue;
    }
    for (const rel of new Set([...Object.keys(want), ...Object.keys(got)])) {
      if (want[rel] !== got[rel]) failures.push(`skill payload ${d}/${rel}: ${got[rel] === undefined ? "not installed" : want[rel] === undefined ? "installed but not in the candidate" : "bytes differ"}`);
    }
  }
  return failures;
}

/** test:board-package (scripts/test-local-board.mjs) with STORYBLOQ_TEST_PACKAGE_ROOT at the install. */
export function runBoardPackage(s: Scenario, pkgDir: string, installedRoot: string): Step {
  const script = join(pkgDir, "scripts", "test-local-board.mjs");
  if (!existsSync(script)) return fail("INCOMPLETE", `missing prerequisite: ${script}`);
  const r = runInScenario(s, script, [], { cwd: pkgDir, timeoutMs: 600_000, extraEnv: { STORYBLOQ_TEST_PACKAGE_ROOT: installedRoot } });
  const p = exitProblem("test:board-package against the install", asExec(r));
  if (p !== null) return fail(p.status, p.reason, ...tail(String(r.stdout ?? "") + String(r.stderr ?? ""), 6));
  const pass = /# pass (\d+)/.exec(String(r.stdout ?? ""))?.[1];
  const failed = /# fail (\d+)/.exec(String(r.stdout ?? ""))?.[1];
  if (pass === undefined || failed !== "0" || Number(pass) === 0) return fail("FAIL", `test:board-package reported pass ${String(pass)}, fail ${String(failed)}`);
  return { ok: true, detail: [`test:board-package against the install: ${pass} passed, 0 failed`] };
}

/** R9's inventory and payload against the INSTALLED bin, on a board initialised by that bin. */
export async function mcpOnInstall(s: Scenario, installedRoot: string, checkout: Deps): Promise<RowResult> {
  const board = join(s.root, "mcp-board");
  mkdirSync(board, { recursive: true });
  const cli = join(installedRoot, EXPECTED_BINS.storybloq!);
  const init = runInScenario(s, cli, ["init", "--name", "release-gate-mcp"], { cwd: board, timeoutMs: 120_000 });
  const ip = exitProblem("init on the MCP board", asExec(init));
  if (ip !== null) return { id: "R9", status: ip.status, detail: [ip.reason] };
  return rowMcp(checkout, liveMcpProbe(cli, board, { ...s.env }));
}

/** Probes of an installed tarball, shared by R11 and R14. */
export async function probeInstalled(s: Scenario, tarball: string, ctx: { name: string; version: string; pkgDir: string; checkout: Deps; boardPackage?: boolean }): Promise<{ failures: string[]; incomplete: string[]; detail: string[]; install?: { root: string; prefix: string } }> {
  const failures: string[] = [];
  const incomplete: string[] = [];
  const detail: string[] = [];
  const take = (st: Step) => (st.ok ? detail.push(...st.detail) : (st.status === "FAIL" ? failures : incomplete).push(...st.detail));
  const inst = installTarball(s, tarball, ctx.name, ctx.version);
  take(inst);
  if (!inst.ok || !inst.root || !inst.prefix) return { failures, incomplete, detail };
  const install = { root: inst.root, prefix: inst.prefix };
  failures.push(...checkBins(inst.root, inst.prefix));
  const smoke = smokeBins(s, inst.root, ctx.version);
  failures.push(...smoke.failures);
  incomplete.push(...smoke.incomplete);
  detail.push(...smoke.detail);
  const mcp = await mcpOnInstall(s, inst.root, ctx.checkout);
  (mcp.status === "PASS" ? detail : mcp.status === "FAIL" ? failures : incomplete).push(...mcp.detail.map((d) => `MCP on the install: ${d}`));
  const payload = compareSkillPayload(ctx.pkgDir, inst.root);
  if (payload.length > 0) failures.push(...payload);
  else detail.push(`skill payload (${SKILL_PAYLOAD_DIRS.join(", ")}) byte-identical to the candidate`);
  if (ctx.boardPackage !== false) take(runBoardPackage(s, ctx.pkgDir, inst.root));
  // Part C: the Codex installer's isolated sub-step (R11 only; R14 runs no board package and no installer).
  if (ctx.boardPackage !== false) {
    const c = installerStep(s, inst.root, ctx.version);
    const f = installerStep(s, inst.root, ctx.version, { stub: false });
    for (const o of [c, f]) {
      failures.push(...o.failures);
      incomplete.push(...o.incomplete);
      detail.push(...o.detail);
    }
  }
  return { failures, incomplete, detail, install };
}

const verdict = (id: string, r: { failures: string[]; incomplete: string[]; detail: string[] }): RowResult => ({
  id,
  status: r.failures.length > 0 ? "FAIL" : r.incomplete.length > 0 ? "INCOMPLETE" : "PASS",
  detail: [...r.failures.map((f) => `FAIL ${f}`), ...r.incomplete.map((f) => `INCOMPLETE ${f}`), ...r.detail],
});

/** R11: pack, check, install, probe. Returns the row and the digest the report records. */
export async function rowPacked(s: Scenario, ctx: { pkgDir: string; name: string; version: string; checkout: Deps; cacheSource?: string }): Promise<{ row: RowResult; digest: string | null; tarball?: string; install?: { root: string; prefix: string } }> {
  const seed = seedNpmCache(s, ctx.cacheSource);
  if (!seed.ok) return { row: { id: "R11", status: seed.status, detail: seed.detail }, digest: null };
  const pack = packCandidate(s, ctx.pkgDir, { name: ctx.name, version: ctx.version });
  if (!pack.ok || !pack.tarball) return { row: { id: "R11", status: pack.ok ? "INCOMPLETE" : pack.status, detail: pack.detail }, digest: null };
  const probed = await probeInstalled(s, pack.tarball, ctx);
  return { row: verdict("R11", { ...probed, detail: [...pack.detail, ...seed.detail, ...probed.detail] }), digest: pack.digest ?? null, tarball: pack.tarball, ...(probed.install ? { install: probed.install } : {}) };
}

// ---------------------------------------------------------------------------
// R14: the registry phase (injected fetcher; the live one needs explicit permission)

export interface Packument {
  readonly "dist-tags"?: Readonly<Record<string, string>>;
  readonly versions?: Readonly<Record<string, { readonly dist?: { readonly integrity?: string; readonly tarball?: string } }>>;
}

export interface RegistryFetcher {
  packument(name: string): Promise<Packument>;
  tarball(url: string): Promise<Buffer>;
}

export const REGISTRY = "https://registry.npmjs.org/";

/** The live fetcher. Refuses to exist without `allowNetwork: "registry"`: only the registry phase, on the owner's word, passes it. */
export function liveRegistryFetcher(opts: { allowNetwork?: "registry"; fetchImpl?: typeof fetch } = {}): RegistryFetcher {
  if (opts.allowNetwork !== "registry") throw new Error("release-gate: the registry fetcher needs allowNetwork \"registry\" (the registry phase, on the owner's word)");
  const doFetch = opts.fetchImpl ?? fetch;
  const get = async (url: string) => {
    if (!url.startsWith(REGISTRY)) throw new Error(`release-gate: refusing a non-registry URL ${url}`);
    // L2: a redirect is an error, never followed: an allowed URL may not hand the read to another origin.
    const res = await doFetch(url, { headers: { accept: "application/json" }, redirect: "error" });
    // Belt and braces for a fetch that followed anyway: the response must come from the registry.
    if (res.redirected || (res.url && !res.url.startsWith(REGISTRY))) throw new Error(`release-gate: ${url} was redirected to ${res.url}`);
    if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
    return res;
  };
  return {
    packument: async (name) => (await (await get(`${REGISTRY}${name.replace("/", "%2F")}`)).json()) as Packument,
    tarball: async (url) => Buffer.from(await (await get(url)).arrayBuffer()),
  };
}

/** A candidate report is the evidence R14 requires: phase candidate, exit 0 (every required row PASS), the same digest. */
export function candidateEvidence(report: GateReport | null, digest: string): string | null {
  if (report === null) return "no final candidate report";
  if (report.phase !== "candidate") return `the report is for phase ${report.phase}`;
  if (report.exitCode !== 0) return `the candidate report is not a complete PASS (exit ${report.exitCode})`;
  if (report.digest !== digest) return `the candidate report names digest ${String(report.digest).slice(0, 27)}..., not this one`;
  // N4: the isolation result is required evidence, and must be clean.
  if (!Array.isArray(report.isolation)) return "the candidate report records no isolation result";
  if (report.isolation.length > 0) return `the candidate run changed a protected decoy: ${report.isolation.join("; ")}`;
  // L1: the exit code is a summary, not evidence. Every required candidate row of the
  // canonical contract must appear exactly once, and PASS.
  const rows = Array.isArray(report.rows) ? report.rows : [];
  for (const spec of rowsFor("candidate").filter((r) => r.required)) {
    const found = rows.filter((r) => r?.id === spec.id);
    if (found.length !== 1) return `the candidate report has ${found.length} ${spec.id} rows, not exactly one`;
    if (found[0]!.status !== "PASS") return `the candidate report's ${spec.id} is ${String(found[0]!.status)}, not PASS`;
  }
  return null;
}

/**
 * R14: the complete-PASS candidate report for the same digest (else OWED); the
 * registry's integrity for the version equals the digest, and so does the
 * hash of the tarball fetched; dist-tags.latest is still the pre-promotion
 * value; then the installed-artifact probes on the registry tarball.
 */
export async function rowRegistry(s: Scenario, ctx: {
  fetcher: RegistryFetcher; name: string; version: string; digest: string; report: GateReport | null; latestBeforePromotion: string;
  pkgDir: string; checkout: Deps; cacheSource?: string; probe?: typeof probeInstalled;
}): Promise<RowResult> {
  const owed = candidateEvidence(ctx.report, ctx.digest);
  if (owed !== null) return { id: "R14", status: "OWED", detail: [owed] };
  let pack: Packument;
  try {
    pack = await ctx.fetcher.packument(ctx.name);
  } catch (e) {
    return { id: "R14", status: "INCOMPLETE", detail: [`registry read failed: ${(e as Error).message}`] };
  }
  const failures: string[] = [];
  const detail: string[] = [];
  const entry = pack.versions?.[ctx.version];
  if (!entry) return { id: "R14", status: "FAIL", detail: [`${ctx.name}@${ctx.version} is not on the registry`] };
  if (entry.dist?.integrity !== ctx.digest) failures.push(`registry integrity ${String(entry.dist?.integrity).slice(0, 27)}... is not the candidate digest`);
  const latest = pack["dist-tags"]?.latest;
  if (latest !== ctx.latestBeforePromotion) failures.push(`dist-tags.latest reads ${String(latest)}, not ${ctx.latestBeforePromotion} (it moved before promotion)`);
  else detail.push(`dist-tags.latest still ${latest}`);
  if (typeof entry.dist?.tarball !== "string") return { id: "R14", status: "FAIL", detail: [...failures, "no tarball URL for the version"] };
  let bytes: Buffer;
  try {
    bytes = await ctx.fetcher.tarball(entry.dist.tarball);
  } catch (e) {
    return { id: "R14", status: "INCOMPLETE", detail: [...failures, `tarball fetch failed: ${(e as Error).message}`] };
  }
  if (sha512Integrity(bytes) !== ctx.digest) failures.push("the fetched tarball's sha512 is not the candidate digest");
  else detail.push("the fetched tarball's sha512 equals the candidate digest");
  if (failures.length > 0) return { id: "R14", status: "FAIL", detail: failures.map((f) => `FAIL ${f}`).concat(detail) };
  const seed = seedNpmCache(s, ctx.cacheSource);
  if (!seed.ok) return { id: "R14", status: seed.status, detail: [...detail, ...seed.detail] };
  const file = join(s.root, "registry.tgz");
  writeFileSync(file, bytes);
  const probed = await (ctx.probe ?? probeInstalled)(s, file, { name: ctx.name, version: ctx.version, pkgDir: ctx.pkgDir, checkout: ctx.checkout, boardPackage: false });
  return verdict("R14", { ...probed, detail: [...detail, ...probed.detail] });
}

/**
 * N3: keeps the checked tarball OUTSIDE the scenario (which is disposed) in
 * the report directory, and verifies the COPY's bytes against the digest. The
 * owner's upload publishes exactly this file.
 */
export function keepTarball(tarball: string, reportDir: string, digest: string, commit: string): { path: string } | { error: string } {
  mkdirSync(reportDir, { recursive: true });
  const dest = join(reportDir, `${commit.slice(0, 10)}-${basename(tarball)}`);
  copyFileSync(tarball, dest);
  const got = sha512Integrity(readFileSync(dest));
  return got === digest ? { path: dest } : { error: `the kept copy ${dest} does not match the digest` };
}
