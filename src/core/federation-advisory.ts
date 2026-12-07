/**
 * T-577 C: one advisory line in status when this repository sits next to a
 * federation root that does not list it. Narrow on purpose (plan v3 section 5,
 * binding correction T4):
 *
 * - Skipped when this board has an orchestrator pointer, is itself an
 *   orchestrator, or sets the top-level `federationAdvisory: false`.
 * - Candidates: the top-level `federationHint` (a path), the parent directory
 *   of this board's root, and the parent's direct children (siblings). At most
 *   64 parent entries are enumerated; more is inconclusive.
 * - A candidate is considered only when it is its own canonical real path
 *   (realpath equals the normalised candidate); otherwise inconclusive, so a
 *   link anywhere in its spelling (an ancestor too) is never read through. The
 *   parent and siblings derive from the board root's REAL path, so a board
 *   reached through a linked spelling still gets its line; the hint is used as
 *   written after tilde expansion and must already be canonical.
 * - No link is followed below a candidate: its `.story` is lstat'ed as a real
 *   directory, `.story/config.json` as a regular file, opened
 *   with O_NOFOLLOW and O_NONBLOCK and re-checked with fstat, at most 256 KiB
 *   each and 1 MiB across candidates. Only `type` and `nodes[*].path` are read.
 * - The identity lookup (T4) is bounded and metadata only: at most 64 registry
 *   entries per candidate, each resolved against the candidate and compared to
 *   this board by realpath and by dev/ino. It MAY stat neighbour paths named by
 *   a registry (realpath and stat follow those). An entry that cannot be
 *   resolved, or more than 64 entries, is inconclusive, EXCEPT an entry whose
 *   path does not exist (ENOENT after the lexical comparison failed): that is
 *   "not this board", because this board exists, so one stale entry does not
 *   silence a federation's neighbours.
 * - Anything inconclusive, unreadable or erroring anywhere makes the whole
 *   advisory silent; a candidate that lists this board silences it too.
 *
 * Guarantee, narrowed: an ancestor replaced by a link between the check and the
 * open is not prevented; the consequence is at most a wrong advisory line,
 * never a write (this reader writes nothing).
 *
 * Residual, stated: synchronous file-system calls cannot be time-bounded
 * without a worker, so a stalled neighbouring directory or a slow registry path
 * can delay status. No time budget is claimed; `federationAdvisory: false` is
 * the off switch.
 */
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { expandTilde, shellQuote } from "./node-register.js";

export const ADVISORY_PARENT_ENTRIES = 64;
export const ADVISORY_REGISTRY_ENTRIES = 64;
export const ADVISORY_CONFIG_BYTES = 256 * 1024;
export const ADVISORY_TOTAL_BYTES = 1024 * 1024;

export interface FederationAdvisory {
  /** hint: the configured hint names the one root; possible: one root found nearby; several: more than one, no command. */
  readonly kind: "hint" | "possible" | "several";
  readonly line: string;
  readonly roots: readonly string[];
}

class Inconclusive extends Error {}

type Verdict = "none" | "listed" | "unlisted";

interface Self {
  readonly real: string;
  readonly dev: number;
  readonly ino: number;
}

/** Hooks for tests only: `stat` replaces the registry-entry identity lookup. */
export interface AdvisoryHooks {
  readonly lookup?: (path: string) => { real: string; dev: number; ino: number };
}

function lookupIdentity(p: string): { real: string; dev: number; ino: number } {
  const real = realpathSync(p);
  const st = statSync(real);
  return { real, dev: st.dev, ino: st.ino };
}

/** Reads a regular file without following a link, bounded; throws Inconclusive on anything odd. */
function readBounded(file: string, budget: { left: number }): string {
  const st = lstatSync(file);
  if (!st.isFile()) throw new Inconclusive();
  if (st.size > ADVISORY_CONFIG_BYTES || st.size > budget.left) throw new Inconclusive();
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const f = fstatSync(fd);
    if (!f.isFile() || f.dev !== st.dev || f.ino !== st.ino) throw new Inconclusive();
    const cap = Math.min(ADVISORY_CONFIG_BYTES, budget.left);
    const buf = Buffer.alloc(cap + 1);
    let n = 0;
    for (;;) {
      const r = readSync(fd, buf, n, buf.length - n, null);
      if (r === 0) break;
      n += r;
      if (n > cap) throw new Inconclusive();
    }
    budget.left -= n;
    return buf.subarray(0, n).toString("utf-8");
  } finally {
    closeSync(fd);
  }
}

/** lstat that maps "nothing there" to undefined and everything else unexpected to Inconclusive. */
function lstatOrNone(p: string) {
  try {
    return lstatSync(p);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw new Inconclusive();
  }
}

function judge(candidate: string, self: Self, budget: { left: number }, hooks: AdvisoryHooks): Verdict {
  let canonical: string;
  try {
    canonical = realpathSync(candidate);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "none";
    throw new Inconclusive();
  }
  if (canonical !== resolve(candidate)) throw new Inconclusive();
  const dir = lstatOrNone(candidate);
  if (!dir) return "none";
  if (dir.isSymbolicLink()) throw new Inconclusive();
  if (!dir.isDirectory()) return "none";
  const story = lstatOrNone(join(candidate, ".story"));
  if (!story) return "none";
  if (!story.isDirectory()) throw new Inconclusive();
  const cfgPath = join(candidate, ".story", "config.json");
  if (!lstatOrNone(cfgPath)) return "none";
  let config: unknown;
  try {
    config = JSON.parse(readBounded(cfgPath, budget));
  } catch {
    throw new Inconclusive();
  }
  if (config === null || typeof config !== "object") throw new Inconclusive();
  const c = config as { type?: unknown; nodes?: unknown };
  if (c.type !== "orchestrator") return "none";
  const nodes = c.nodes;
  if (nodes === undefined) return "unlisted";
  if (nodes === null || typeof nodes !== "object" || Array.isArray(nodes)) throw new Inconclusive();
  const entries = Object.values(nodes as Record<string, unknown>);
  if (entries.length > ADVISORY_REGISTRY_ENTRIES) throw new Inconclusive();
  const lookup = hooks.lookup ?? lookupIdentity;
  for (const entry of entries) {
    const p = (entry as { path?: unknown } | null)?.path;
    if (typeof p !== "string" || p === "") throw new Inconclusive();
    const expanded = expandTilde(p);
    const lexical = isAbsolute(expanded) ? resolve(expanded) : resolve(candidate, expanded);
    if (lexical === self.real) return "listed";
    let id: { real: string; dev: number; ino: number };
    try {
      id = lookup(lexical);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Inconclusive();
    }
    if (id.real === self.real || (id.dev === self.dev && id.ino === self.ino)) return "listed";
  }
  return "unlisted";
}

/** The parent's direct children, at most 64 entries enumerated; more is inconclusive. */
function siblings(parent: string, selfName: string): string[] {
  let dir;
  try {
    dir = opendirSync(parent);
  } catch {
    throw new Inconclusive();
  }
  const out: string[] = [];
  try {
    let seen = 0;
    for (let e = dir.readSync(); e !== null; e = dir.readSync()) {
      if (++seen > ADVISORY_PARENT_ENTRIES) throw new Inconclusive();
      if (e.name !== selfName && e.name !== ".story") out.push(join(parent, e.name));
    }
  } catch (err) {
    if (err instanceof Inconclusive) throw err;
    throw new Inconclusive();
  } finally {
    dir.closeSync();
  }
  return out.sort();
}

/**
 * The advisory for the board at `root` with its loaded `config`, or null when
 * skipped, settled as nothing to say, or inconclusive. Never throws.
 */
export function federationAdvisory(root: string, config: Record<string, unknown>, hooks: AdvisoryHooks = {}): FederationAdvisory | null {
  if (config.federationAdvisory === false) return null;
  if (config.type === "orchestrator") return null;
  if (typeof config.orchestrator === "string" && config.orchestrator !== "") return null;
  try {
    const real = realpathSync(root);
    const st = statSync(real);
    const self: Self = { real, dev: st.dev, ino: st.ino };
    const parent = dirname(real);
    const hintRaw = config.federationHint;
    if (hintRaw !== undefined && (typeof hintRaw !== "string" || hintRaw === "")) return null;
    const hint = typeof hintRaw === "string" ? (() => {
      const e = expandTilde(hintRaw);
      return isAbsolute(e) ? resolve(e) : resolve(real, e);
    })() : undefined;
    const candidates: string[] = [];
    for (const c of [hint, parent, ...siblings(parent, basename(real))]) {
      if (c !== undefined && c !== real && !candidates.includes(c)) candidates.push(c);
    }
    const budget = { left: ADVISORY_TOTAL_BYTES };
    const unlisted: string[] = [];
    for (const c of candidates) {
      const v = judge(c, self, budget, hooks);
      if (v === "listed") return null;
      if (v === "unlisted") unlisted.push(c);
    }
    if (unlisted.length === 0) return null;
    if (unlisted.length > 1) {
      return { kind: "several", roots: unlisted, line: `Federation: ${unlisted.length} federation roots next to this repository do not list it; if it belongs to one, register it from that root with \`storybloq node register\` (set federationAdvisory to false to silence this).` };
    }
    const only = unlisted[0]!;
    const command = `storybloq node register ${shellQuote(real)}`;
    if (only === hint) {
      return { kind: "hint", roots: unlisted, line: `Federation: this repository is not registered with its federation root ${only}; run \`${command}\` from ${shellQuote(only)}.` };
    }
    return { kind: "possible", roots: unlisted, line: `Federation: ${only} is a federation root that does not list this repository; if it belongs there, run \`${command}\` from ${shellQuote(only)} (set federationAdvisory to false to silence this).` };
  } catch {
    return null;
  }
}
