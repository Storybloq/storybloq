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
  // Refinement: a name bound to text that mentions an already-known CLI name (a template string such as
  // `node ${CLI} status`, or a concatenation) holds the CLI too; repeated to a fixpoint.
  for (let changed = true; changed; ) {
    changed = false;
    const known = new RegExp(`\\b(?:${[...names].join("|")})\\b`);
    for (const m of src.matchAll(assign)) {
      const rhs = m[2] ?? "";
      if (names.has(m[1]!)) continue;
      // Only TEXT built from a CLI name propagates (a template string or a concatenation), never a call's result.
      const built = /^`/.test(rhs.trim()) || /\+/.test(rhs) || /^\w+\s*;?$/.test(rhs.trim());
      if (CLI_LITERAL.test(rhs) || (built && known.test(rhs))) {
        names.add(m[1]!);
        changed = true;
      }
    }
    // K2: symlink(cli, dest), cp(cli, dest), writeFile(dest, text naming the cli): a plain-name dest holds the CLI.
    for (const m of src.matchAll(CREATING_CALLS)) {
      const args = topArgs(callText(src, (m.index ?? 0) + m[0].length - 1));
      const writes = m[1]!.startsWith("writeFile");
      const [from, dest] = writes ? [args.slice(1).join(","), args[0] ?? ""] : [args[0] ?? "", args[1] ?? ""];
      if (!/^\w+$/.test(dest) || names.has(dest)) continue;
      if (CLI_LITERAL.test(from) || known.test(from)) {
        names.add(dest);
        changed = true;
      }
    }
  }
  return [...names];
}

/** Calls whose arguments are a path being read, written or linked, never run. */
const PATH_ONLY_CALLS = /^(?:existsSync|statSync|lstatSync|readFile|readFileSync|rm|rmSync|realpathSync|createHash)$/;

/**
 * K2: calls that CREATE something runnable from their source: a symlink or a copy of the CLI, or a file (a shim)
 * whose written text names it. Never data. When the destination is a plain name, that name holds the CLI too.
 */
const CREATING_CALLS = /\b(symlink|symlinkSync|cp|cpSync|copyFile|copyFileSync|writeFile|writeFileSync)\s*\(/g;

/** Top-level comma split of a call's argument text (string-, bracket- and template-aware). */
function topArgs(call: string): string[] {
  const inner = call.slice(1, -1);
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      out.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(inner.slice(start).trim());
  return out;
}

/**
 * Refinement of rule (b): true when the code mentions the built CLI where it could be run. A mention is DATA, and
 * not counted, when it is an object key (`"dist/cli.js": ...`, a hash record) or sits inside a path-only call
 * (a symlink target, an existence check). CLI_PATH always counts.
 */
export function namesCliForSpawn(code: string): boolean {
  if (/\bCLI_PATH\b/.test(code)) return true;
  const re = new RegExp(CLI_LITERAL.source, "g");
  for (const m of code.matchAll(re)) {
    const end = (m.index ?? 0) + m[0].length;
    if (/^["']\s*:/.test(code.slice(end, end + 8))) continue;
    if (insidePathOnlyCall(code, m.index ?? 0)) continue;
    return true;
  }
  return false;
}

/** True when an enclosing call of position `at` (walking outward through unclosed parentheses) is path-only. */
function insidePathOnlyCall(code: string, at: number): boolean {
  let depth = 0;
  for (let i = at - 1; i >= 0 && i > at - 2000; i--) {
    const c = code[i]!;
    if (c === ")") depth++;
    else if (c === "(") {
      if (depth > 0) { depth--; continue; }
      const callee = /(\w+)\s*$/.exec(code.slice(Math.max(0, i - 40), i))?.[1] ?? "";
      if (PATH_ONLY_CALLS.test(callee)) return true;
    } else if (c === ";" && depth === 0) return false;
  }
  return false;
}

/** The text of a call's arguments, from its opening parenthesis to the matching close (string-aware). */
export function callText(src: string, open: number): string {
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
      // A `git config` call only STORES a command; rule (c) judges where git later runs it.
      if (/^\(\s*["']git["']\s*,\s*\[\s*["']config["']/.test(args)) continue;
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
  if (handsCliToGitUnisolated(source)) return true;
  const code = stripComments(source);
  const namesCli = namesCliForSpawn(code);
  const spawns = /\b(spawnSync|spawn|execFileSync|execFile|execa)\s*\(/.test(code);
  // T-570 gate change (2): runInScenario is the release gate's own isolated runner (allowlisted env, scenario HOME, explicit binary).
  const isolatedCall = /\b(?:runE2ECli|runInScenario)\s*\(/.test(code) || directCliSpawns(source).some((s) => s.isolated) || isolatedEnv(code, fixtureNames(code));
  return namesCli && spawns && !isolatedCall;
}

/**
 * Rule (c), a command string handed to another program: a line that writes a git `config` value naming the built CLI
 * (a merge driver, an editor, a hook command) makes git RUN the CLI later, with the environment of whichever git call
 * triggers it. Such a file is isolated only when its git calls start from a fixture's environment
 * (`baseEnv: <fixture>.env(` or `.minimalEnv(`). A CLI name in a `sh -c` command is already a direct spawn (the
 * command's text names the CLI, through cliNames' template propagation). Residual, stated: a command string the CLI
 * PRINTS and the test then runs arrives as data the scan cannot see; it is caught only where that run is a direct
 * spawn naming no CLI, i.e. not at all, so such files rely on review.
 * Residuals of the git rule, stated (L1/L2 are the last widening; review covers the rest): a trigger subcommand
 * that reaches git only through a variable (args assembled at run time) is not seen at the call; a wrapper defined
 * in another module is judged by its name alone (git-named helpers need their own baseEnv at the call); a driver
 * installed by a CLI command (team setup) rather than a literal config write is not a handoff this rule sees.
 */
export function handsCliToGitUnisolated(source: string): boolean {
  const src = stripComments(source);
  const nameRe = new RegExp(`\\b(?:${cliNames(src).join("|")})\\b`);
  const hands = src.split("\n").some((line) => /["']config["']/.test(line) && (CLI_LITERAL.test(line) || nameRe.test(line)));
  if (!hands) return false;
  const fixtures = fixtureNames(src);
  const RAW = /^(?:spawnSync|spawn|execFileSync|execFile|execa)$/;
  const has = (text: string, re: RegExp): boolean => [...text.matchAll(re)].some((m) => fixtures.has(m[1]!));
  // L2: baseEnv is an option of the fixture git helpers only; a raw subprocess call ignores it and needs `env:`.
  const sealedCall = (callee: string, args: string): boolean =>
    RAW.test(callee) ? has(args, /\benv\s*:\s*(\w+)\.(?:env|minimalEnv)\(/g) : has(args, /\bbaseEnv\s*:\s*(\w+)\.(?:env|minimalEnv)\(/g);
  const isGitCall = (callee: string, args: string, wrappers: Map<string, boolean>): boolean =>
    (RAW.test(callee) && /^\(\s*["']git["']/.test(args)) || (!RAW.test(callee) && /git/i.test(callee)) || wrappers.has(callee);
  const calls = (text: string): { callee: string; args: string; head: string }[] =>
    [...text.matchAll(/\b(\w+)\s*\(/g)].map((m) => ({
      callee: m[1]!,
      args: callText(text, (m.index ?? 0) + m[0].length - 1),
      head: text.slice(text.lastIndexOf("\n", m.index ?? 0) + 1, m.index ?? 0),
    }));
  // L1: a file-local wrapper is sealed only when EVERY git call in its body is sealed (and it makes at least one).
  const bodies = new Map<string, string>();
  for (const m of src.matchAll(/\b(?:function\s+(\w+)\s*\(|(?:const|let)\s+(\w+)\s*=\s*(?:async\s*)?\()/g)) {
    const at = (m.index ?? 0) + m[0].length - 1;
    const params = callText(src, at);
    const rest = src.slice(at + params.length);
    const brace = /^\s*(?::[^={]*)?(?:=>)?\s*\{/.exec(rest);
    bodies.set(m[1] ?? m[2]!, brace ? blockText(rest, brace[0].length - 1) : rest.split("\n")[0]!);
  }
  const wrappers = new Map<string, boolean>([...bodies.keys()].map((k) => [k, false]));
  for (let i = 0; i < 4; i++) {
    for (const [name, body] of bodies) {
      const gits = calls(body).filter((c) => c.callee !== name && isGitCall(c.callee, c.args, wrappers));
      wrappers.set(name, gits.length > 0 && gits.every((c) => (wrappers.has(c.callee) ? wrappers.get(c.callee)! : sealedCall(c.callee, c.args))));
    }
  }
  // K1: every git call that can run the configured driver must itself be sealed, or be a sealed wrapper's call.
  for (const c of calls(src)) {
    if (!TRIGGER.test(c.args) || /\b(?:function|const|let)\s*$/.test(c.head)) continue;
    if (!isGitCall(c.callee, c.args, wrappers)) continue;
    if (wrappers.has(c.callee) ? wrappers.get(c.callee)! : sealedCall(c.callee, c.args)) continue;
    return true;
  }
  return false;
}

/** git subcommands that can run a configured merge driver, as string literals in a call's arguments. */
const TRIGGER = /["'](?:merge|rebase|cherry-pick|pull|am|revert)["']|["']stash["']\s*,\s*["'](?:apply|pop)["']|["']checkout["']\s*,\s*["']-m["']/;

/** The text of a brace block from its opening brace to the matching close (string-aware). */
function blockText(src: string, open: number): string {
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
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return src.slice(open, i + 1);
  }
  return src.slice(open);
}
