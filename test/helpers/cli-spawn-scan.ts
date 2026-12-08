/**
 * T-577 B (Y3): finds DIRECT spawns of the built CLI in a test source, judging
 * each call on its own. A spawn call (spawnSync, spawn, execFileSync,
 * execFile, execa) whose argument text names the built CLI (dist/cli.js,
 * CLI_PATH, or a variable assigned from either) is a direct spawn. It is
 * isolated only when that same call passes `env: <name>.env(...)` where
 * <name> is bound to an E2ECliFixture in the file (see fixtureNames). Comments are removed first, so a fixture name
 * in a comment or an unused import exempts nothing, and an isolated call
 * beside a bare one does not cover the bare one.
 */

const CLI_LITERAL = /dist\/cli\.js|["']dist["']\s*,\s*["']cli\.js["']/;
const ENV_CALL = /\benv\s*:\s*(\w+)\.(?:env|minimalEnv)\(/g;

/**
 * Y5: names that hold an E2ECliFixture in this source: assigned from
 * `E2ECliFixture.create(` (with or without await), or declared with the type
 * `E2ECliFixture` (a parameter or a `let` filled later). An `.env()` on any
 * other object, e.g. `{ env: () => process.env }`, isolates nothing.
 * Residual, stated: a name typed E2ECliFixture is trusted by its type; the
 * class has a private constructor, so an object literal does not satisfy it
 * under tsc.
 */
export function fixtureNames(src: string): Set<string> {
  const names = new Set<string>();
  for (const m of src.matchAll(/\b(\w+)\s*=\s*(?:await\s+)?E2ECliFixture\.create\(/g)) names.add(m[1]!);
  for (const m of src.matchAll(/\b(\w+)\s*\??\s*:\s*E2ECliFixture\b/g)) names.add(m[1]!);
  return names;
}

/** True when the text passes `env: <fixture>.env(` or `env: <fixture>.minimalEnv(` for a name bound to an E2ECliFixture. */
function isolatedEnv(text: string, fixtures: Set<string>): boolean {
  for (const m of text.matchAll(ENV_CALL)) if (fixtures.has(m[1]!)) return true;
  return false;
}

/** Removes block and line comments (a line comment must not follow a colon or quote, so URLs survive). */
export function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

/** Names bound to the built CLI's path in this source, plus CLI_PATH. */
export function cliNames(src: string): string[] {
  const names = new Set<string>(["CLI_PATH"]);
  const assign = /\b(?:const|let|var)\s+(\w+)\s*=\s*([^;\n]*)/g;
  for (const m of src.matchAll(assign)) {
    const rhs = m[2] ?? "";
    if (CLI_LITERAL.test(rhs) || /\bCLI_PATH\b/.test(rhs)) names.add(m[1]!);
  }
  return [...names];
}

/** The text of a call's arguments, from its opening parenthesis to the matching close (string-aware). */
function callText(src: string, open: number): string {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < src.length; i++) {
    const c = src[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}

export interface DirectSpawn {
  readonly line: number;
  readonly isolated: boolean;
}

/**
 * Also follows file-local WRAPPERS: a function or arrow bound to a name whose
 * body spawns (or calls another wrapper) with arguments that do not name the
 * CLI itself, e.g. `const run = (...a) => spawnSync(a[0], a.slice(1), { env })`.
 * A call of such a wrapper whose arguments name the CLI is a direct spawn,
 * isolated only if the wrapper's own spawn passes the fixture's env.
 */
export function directCliSpawns(source: string): DirectSpawn[] {
  const src = stripComments(source);
  const names = cliNames(src);
  const nameRe = new RegExp(`\\b(?:${names.join("|")})\\b`);
  const fixtures = fixtureNames(src);
  const wrappers = new Map<string, boolean>();
  const lineOf = (i: number) => src.slice(0, i).split("\n").length;
  const scan = (): DirectSpawn[] => {
    const callees = ["spawnSync", "spawn", "execFileSync", "execFile", "execa", ...wrappers.keys()];
    const re = new RegExp(`\\b(${callees.join("|")})\\s*\\(`, "g");
    const out: DirectSpawn[] = [];
    for (const m of src.matchAll(re)) {
      const at = m.index ?? 0;
      const before = src.slice(Math.max(0, at - 1), at);
      if (before === "." && wrappers.has(m[1]!)) continue;
      const lineStart = src.lastIndexOf("\n", at) + 1;
      const head = src.slice(lineStart, at);
      // The definition site of a wrapper is not a call of it.
      if (new RegExp(`\\b(?:const|let|var|function)\\s+${m[1]}\\b`).test(head)) continue;
      const args = callText(src, at + m[0].length - 1);
      const own = wrappers.has(m[1]!) ? wrappers.get(m[1]!)! : isolatedEnv(args, fixtures);
      if (CLI_LITERAL.test(args) || nameRe.test(args)) {
        out.push({ line: lineOf(at), isolated: own });
        continue;
      }
      const def = /\b(?:const|let|var|function)\s+(\w+)\b/.exec(head);
      if (def && !wrappers.has(def[1]!)) wrappers.set(def[1]!, own);
    }
    return out;
  };
  let result = scan();
  for (let i = 0; i < 4; i++) {
    const size = wrappers.size;
    result = scan();
    if (wrappers.size === size) break;
  }
  return result;
}

/** True when the source spawns the built CLI directly at least once without the fixture's environment. */
export function hasUnisolatedCliSpawn(source: string): boolean {
  return directCliSpawns(source).some((s) => !s.isolated);
}

/**
 * The file-level verdict. A file offends when (a) any direct spawn of the
 * built CLI found by `directCliSpawns` is unisolated, or (b) its CODE (comments
 * removed) names the built CLI, calls any spawn function, and makes NO isolated
 * call at all (no `runE2ECli(` and no spawn passing `env: <name>.env(`). Rule
 * (b) catches a CLI path handed to a spawn through function parameters, which
 * the call-site scan cannot follow. Residual, stated: a file with at least one
 * isolated call AND a bare spawn whose CLI arrives only through parameters is
 * not detected.
 */
export function isUnisolatedCliSpawner(source: string): boolean {
  if (hasUnisolatedCliSpawn(source)) return true;
  const code = stripComments(source);
  const namesCli = CLI_LITERAL.test(code) || /\bCLI_PATH\b/.test(code);
  const spawns = /\b(spawnSync|spawn|execFileSync|execFile|execa)\s*\(/.test(code);
  // T-570 gate change (2): runInScenario is the release gate's own isolated runner (allowlisted env, scenario HOME, explicit binary).
  const isolatedCall = /\b(?:runE2ECli|runInScenario)\s*\(/.test(code) || directCliSpawns(source).some((s) => s.isolated) || isolatedEnv(code, fixtureNames(code));
  return namesCli && spawns && !isolatedCall;
}
