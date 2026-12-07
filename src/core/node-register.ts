import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { withProjectLock, writeConfigUnlocked } from "./project-loader.js";
import { canonicalPointer, clearOrchestratorPointer, writeOrchestratorPointer } from "./orchestrator-link.js";
import { displayIdOf } from "./resolver.js";
import { runOutsideBoardWriteContext } from "./board-write-recorder.js";
import { NodeNameSchema, RESERVED_NODE_NAMES, validateOrchestratorOverlay } from "../models/federation-config.js";
import type { Config } from "../models/config.js";

/**
 * T-577: `storybloq node register <path>`, run from a federation root.
 *
 * Two EXISTING operations in sequence, each under its own board's lock and
 * through its own existing config write: step 1 adds the node to the root's
 * registry (the `node add` logic, under the ROOT lock); step 2 records the
 * root in the node's pointer (the `node link` logic, under the NODE lock). No
 * write to one board is ever made while the other board's lock is held, and
 * there is no new lock primitive.
 *
 * NOT ATOMIC, and not claimed to be: registration performs two separate writes
 * to two boards and can leave a partial state. Root-only (the root lists the
 * node, the node has no pointer here) is a supported, ASYMMETRIC state: the
 * root already reads and, where allowed, writes down into the node; the node
 * does not yet read up. It is the state `node add` alone has always produced.
 * It is detected (`node list` marks it), completed by running register again,
 * and reported with the commands that finish or undo it whenever step 2 does
 * not succeed.
 *
 * The intended entry and both boards' canonical identities are captured at
 * the start (T1). Each step re-checks them inside its own lock, and after the
 * steps the root's membership is read again before completion is reported, so
 * an entry removed or redirected between the steps is reported, not hidden.
 * The remaining race: another command can still change either board after
 * that final observation; what is reported is what was observed.
 *
 * After the steps, the relationship is OBSERVED with a bounded read-only read
 * of the node's pointer (T3); a failed write never implies an absent pointer.
 *
 * T-520 still stands (the root never writes into another checkout) with this
 * single explicit exception: the person names the node's path in the command.
 * The node's file is never recorded for the root's `--commit`; it is reported
 * for the node's owner to commit there.
 */

export const NODE_CONFIG_MAX_BYTES = 1024 * 1024;
export const POINTER_READ_MAX_BYTES = 256 * 1024;

export interface BoardIdentity {
  readonly real: string;
  readonly dev: number;
  readonly ino: number;
}

export function expandTilde(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

/**
 * Path safety for a board this command writes (3.3): its realpath is a
 * directory, `.story` is a real directory, `.story/config.json` a regular file
 * of at most 1 MiB, and it is the top level of a non-bare git repository (a
 * board nested in another repository without its own is refused; a separate
 * nested repository or a worktree is accepted). A git error refuses.
 */
export function checkBoard(path: string): { ok: true; id: BoardIdentity } | { ok: false; reason: string } {
  let real: string;
  try {
    real = realpathSync(path);
  } catch {
    return { ok: false, reason: `path does not exist: ${path}` };
  }
  try {
    const st = statSync(real);
    if (!st.isDirectory()) return { ok: false, reason: `not a directory: ${real}` };
    const story = lstatSync(join(real, ".story"));
    if (!story.isDirectory()) return { ok: false, reason: `${real}/.story is not a real directory (a link or a file)` };
    const cfg = lstatSync(join(real, ".story", "config.json"));
    if (!cfg.isFile()) return { ok: false, reason: `${real}/.story/config.json is not a regular file` };
    if (cfg.size > NODE_CONFIG_MAX_BYTES) return { ok: false, reason: `${real}/.story/config.json is larger than 1 MiB` };
    let out: string;
    try {
      out = execFileSync("git", ["-C", real, "rev-parse", "--is-bare-repository", "--show-toplevel"], {
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 10_000,
      });
    } catch {
      return { ok: false, reason: `${real} is not inside a git repository (git rev-parse failed)` };
    }
    const [bare, top] = out.trim().split("\n");
    if (bare !== "false" || !top) return { ok: false, reason: `${real}: git reported no work tree` };
    let topReal: string;
    try {
      topReal = realpathSync(top);
    } catch {
      return { ok: false, reason: `${real}: cannot resolve the git top level` };
    }
    if (topReal !== real) return { ok: false, reason: `${real} is not the top level of its own git repository (it is inside ${topReal})` };
    return { ok: true, id: { real, dev: st.dev, ino: st.ino } };
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    return { ok: false, reason: `${real}: ${code === "ENOENT" ? "no .story/config.json" : `filesystem error ${code ?? "unknown"}`}` };
  }
}

export type Relationship = "linked" | "unlinked" | "another-root" | "unknown";

export interface Observation {
  readonly relationship: Relationship;
  readonly detail?: string;
}

/**
 * The node's pointer, read without a lock and bounded: the config must be a
 * regular file of at most 256 KiB that parses. Anything unreadable is
 * `unknown`, never `linked` and never `unlinked`.
 */
export function observeRelationship(nodeReal: string, rootReal: string): Observation {
  const path = join(nodeReal, ".story", "config.json");
  let raw: string;
  try {
    const st = lstatSync(path);
    if (!st.isFile()) return { relationship: "unknown", detail: "the node's config is not a regular file" };
    if (st.size > POINTER_READ_MAX_BYTES) return { relationship: "unknown", detail: "the node's config is too large to read here" };
    raw = readFileSync(path, "utf-8");
  } catch (err: unknown) {
    return { relationship: "unknown", detail: `the node's config cannot be read (${(err as NodeJS.ErrnoException).code ?? "error"})` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { relationship: "unknown", detail: "the node's config does not parse" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { relationship: "unknown", detail: "the node's config is not an object" };
  const pointer = (parsed as Record<string, unknown>).orchestrator;
  if (pointer === undefined || pointer === null || pointer === "") return { relationship: "unlinked" };
  if (typeof pointer !== "string") return { relationship: "unknown", detail: "the node's pointer is not a path" };
  const canonical = canonicalPointer(nodeReal, pointer);
  if (canonical === undefined) return { relationship: "unknown", detail: `the node's pointer ${pointer} cannot be resolved` };
  if (canonical === rootReal) return { relationship: "linked" };
  return { relationship: "another-root", detail: canonical };
}

/** The canonical path of a registry entry, resolved as the root reads it; undefined when it cannot be resolved. */
function entryReal(rootReal: string, entry: unknown): string | undefined {
  const p = (entry as { path?: unknown } | null)?.path;
  if (typeof p !== "string" || p === "") return undefined;
  const expanded = expandTilde(p);
  try {
    return realpathSync(isAbsolute(expanded) ? expanded : resolve(rootReal, expanded));
  } catch {
    return undefined;
  }
}

export type Membership = "listed" | "absent" | "redirected" | "unknown";

/** The root's registry entry for `name`, read without a lock after the steps (T1). */
export function observeMembership(rootReal: string, name: string, nodeReal: string): { state: Membership; detail?: string } {
  // W4: bounded and validated; any shape it cannot settle is unknown, never absent.
  const path = join(rootReal, ".story", "config.json");
  let parsed: unknown;
  try {
    const st = lstatSync(path);
    if (!st.isFile()) return { state: "unknown", detail: "the root's config is not a regular file" };
    if (st.size > NODE_CONFIG_MAX_BYTES) return { state: "unknown", detail: "the root's config is larger than 1 MiB" };
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return { state: "unknown", detail: "the root's config cannot be read or parsed" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { state: "unknown", detail: "the root's config is not an object" };
  const nodes = (parsed as Record<string, unknown>).nodes;
  if (nodes === undefined) return { state: "absent" };
  if (nodes === null || typeof nodes !== "object" || Array.isArray(nodes)) return { state: "unknown", detail: "the root's node registry is not an object" };
  if (!Object.hasOwn(nodes, name)) return { state: "absent" };
  const real = entryReal(rootReal, (nodes as Record<string, unknown>)[name]);
  if (real === nodeReal) return { state: "listed" };
  return { state: "redirected", detail: real ?? "an unresolvable path" };
}

export type RootStep = "added" | "present" | "refused" | "failed";
export type NodeStep = "linked" | "already-linked" | "refused" | "failed" | "not-run";
export type RegistrationState = "registered" | "root-only" | "node-only" | "not-registered" | "unknown";

export interface RegisterResult {
  readonly ok: boolean;
  readonly name: string;
  readonly node: string;
  readonly root: string;
  readonly steps: {
    readonly root: { readonly outcome: RootStep; readonly reason?: string };
    readonly node: { readonly outcome: NodeStep; readonly reason?: string };
  };
  readonly observed: Observation;
  readonly membership: { readonly state: Membership; readonly detail?: string };
  readonly state: RegistrationState;
  /** W2: whether both boards are still the ones captured at the start. */
  readonly identity: { readonly root: "same" | "changed"; readonly node: "same" | "changed" };
  /** W3: what is left to do, from the observed state. */
  readonly remaining: string;
  readonly nodeFilesWritten: readonly string[];
  readonly finish: readonly string[];
  readonly undo: readonly string[];
}

export type RegisterOutcome = RegisterResult | { readonly ok: false; readonly refused: string };

function stateOf(membership: Membership, rel: Relationship): RegistrationState {
  if (membership === "unknown" || rel === "unknown") return "unknown";
  const listed = membership === "listed";
  if (listed && rel === "linked") return "registered";
  if (listed) return "root-only";
  if (rel === "linked") return "node-only";
  return "not-registered";
}

/** Test seam: runs between step 1 and step 2 (deterministic interleaving rows). */
export interface RegisterHooks {
  readonly betweenSteps?: () => Promise<void> | void;
  /** Passed to the link step's afterSnapshot seam. */
  readonly duringLink?: () => Promise<void> | void;
  /** Runs after both steps, before the observation (the malformed-root rows). */
  readonly afterSteps?: () => Promise<void> | void;
}

/** POSIX single-quote a path for a printed command. */
export function shellQuote(p: string): string {
  return /^[A-Za-z0-9_./~:@%+=,-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

export async function registerNode(
  rootPath: string,
  nodeArg: string,
  opts: { as?: string } = {},
  hooks: RegisterHooks = {},
): Promise<RegisterOutcome> {
  const rootCheck = checkBoard(rootPath);
  if (!rootCheck.ok) return { ok: false, refused: `the root: ${rootCheck.reason}` };
  const nodeCheck = checkBoard(resolve(expandTilde(nodeArg)));
  if (!nodeCheck.ok) return { ok: false, refused: `the node: ${nodeCheck.reason}` };
  const root = rootCheck.id;
  const node = nodeCheck.id;
  if (node.real === root.real) return { ok: false, refused: "the node is the root itself" };
  const name = opts.as ?? basename(node.real).toLowerCase();
  const nameResult = NodeNameSchema.safeParse(name);
  if (!nameResult.success) {
    return { ok: false, refused: `invalid node name "${name}": ${nameResult.error.issues.map((i) => i.message).join(", ")}${opts.as ? "" : " (pass --as <name>)"}` };
  }
  if (RESERVED_NODE_NAMES.includes(name)) return { ok: false, refused: `node name "${name}" is reserved (pass --as <name>)` };

  /** The snapshot each step re-checks inside its own lock (T1). */
  /** W2: BOTH captured boards, re-validated (path safety and identity) without taking the other board's lock. */
  const sameBoard = (id: BoardIdentity, label: "root" | "node"): string | undefined => {
    const again = checkBoard(id.real);
    if (!again.ok) return `the ${label} changed: ${again.reason}`;
    if (again.id.dev !== id.dev || again.id.ino !== id.ino) return `the ${label}'s directory was replaced while registering`;
    return undefined;
  };
  const sameBoth = (): string | undefined => sameBoard(root, "root") ?? sameBoard(node, "node");

  // Step 1: the root side, under the ROOT lock only.
  let rootStep = { outcome: "failed", reason: "did not run" } as { outcome: RootStep; reason?: string };
  try {
    await withProjectLock(root.real, { strict: false }, async ({ state }) => {
      const config = state.config as unknown as Record<string, unknown>;
      if (config.type !== "orchestrator") {
        rootStep = { outcome: "refused", reason: "this project is not a federation root (`storybloq init --type orchestrator`)" };
        return;
      }
      const changed = sameBoth();
      if (changed) {
        rootStep = { outcome: "refused", reason: changed };
        return;
      }
      const nodes = (config.nodes ?? {}) as Record<string, unknown>;
      for (const [other, entry] of Object.entries(nodes)) {
        if (other !== name && entryReal(root.real, entry) === node.real) {
          rootStep = { outcome: "refused", reason: `this path is already registered as "${other}"` };
          return;
        }
      }
      if (Object.hasOwn(nodes, name)) {
        if (entryReal(root.real, nodes[name]) === node.real) {
          rootStep = { outcome: "present" };
          return;
        }
        rootStep = { outcome: "refused", reason: `the name "${name}" is taken by another path (pass --as <name>)` };
        return;
      }
      const updated = { ...config, nodes: { ...nodes, [name]: { path: node.real } } };
      const overlay = validateOrchestratorOverlay(updated);
      if (!overlay.valid) {
        rootStep = { outcome: "refused", reason: `validation failed: ${overlay.errors.join("; ")}` };
        return;
      }
      await writeConfigUnlocked(updated as unknown as Config, root.real);
      rootStep = { outcome: "added" };
    });
  } catch (err: unknown) {
    rootStep = { outcome: "failed", reason: err instanceof Error ? err.message : String(err) };
  }

  if (rootStep.outcome === "refused" || rootStep.outcome === "failed") {
    return { ok: false, refused: rootStep.reason ?? "the root step failed" };
  }

  await hooks.betweenSteps?.();

  // Step 2: the node side, under the NODE lock only, outside the recorder.
  let nodeStep: { outcome: NodeStep; reason?: string } = { outcome: "not-run" };
  const written: string[] = [];
  try {
    const link = await runOutsideBoardWriteContext(() =>
      writeOrchestratorPointer(node.real, root.real, { refuseOther: true, checkInLock: sameBoth, ...(hooks.duringLink ? { afterSnapshot: hooks.duringLink } : {}) }),
    );
    if (link.ok) {
      nodeStep = { outcome: link.unchanged ? "already-linked" : "linked" };
      if (!link.unchanged) written.push(join(node.real, ".story", "config.json"));
    } else {
      nodeStep = { outcome: "refused", reason: link.reason };
    }
  } catch (err: unknown) {
    nodeStep = { outcome: "failed", reason: err instanceof Error ? err.message : String(err) };
  }

  await hooks.afterSteps?.();
  const identity = {
    root: sameBoard(root, "root") === undefined ? ("same" as const) : ("changed" as const),
    node: sameBoard(node, "node") === undefined ? ("same" as const) : ("changed" as const),
  };
  let observed: Observation;
  let membership: { state: Membership; detail?: string };
  try {
    observed = observeRelationship(node.real, root.real);
    membership = observeMembership(root.real, name, node.real);
  } catch (err: unknown) {
    observed = { relationship: "unknown", detail: err instanceof Error ? err.message : String(err) };
    membership = { state: "unknown" };
  }
  const state = identity.root === "same" && identity.node === "same" ? stateOf(membership.state, observed.relationship) : "unknown";
  const plan = recovery(state, name, node.real, root.real, observed, membership, identity);
  const finish = plan.finish;
  const undo = plan.undo;
  return {
    ok: state === "registered",
    name,
    node: node.real,
    root: root.real,
    steps: { root: rootStep, node: nodeStep },
    observed,
    membership,
    state,
    identity,
    remaining: plan.remaining,
    nodeFilesWritten: written,
    finish,
    undo,
  };
}

/**
 * W3: the finish and undo instructions, generated from the OBSERVED state.
 * They keep the name (--as), quote paths, and never recommend removing an
 * entry that was redirected to another node or cannot be read.
 */
export function recovery(
  state: RegistrationState,
  name: string,
  nodeReal: string,
  rootReal: string,
  observed: Observation,
  membership: { state: Membership; detail?: string },
  identity: { root: "same" | "changed"; node: "same" | "changed" },
): { finish: string[]; undo: string[]; remaining: string } {
  const q = shellQuote;
  const fromRoot = (c: string) => `${c}   (from ${q(rootReal)})`;
  const fromNode = (c: string) => `${c}   (from ${q(nodeReal)})`;
  const register = fromRoot(`storybloq node register ${q(nodeReal)} --as ${q(name)}`);
  if (state === "registered") return { finish: [], undo: [], remaining: "nothing" };
  if (identity.root === "changed" || identity.node === "changed") {
    return { finish: [], undo: [], remaining: `a board was replaced or changed while registering (root: ${identity.root}, node: ${identity.node}); inspect both configs before running anything` };
  }
  if (state === "unknown") {
    return { finish: [], undo: [], remaining: `the final state could not be read (${observed.detail ?? membership.detail ?? "unreadable"}); inspect both configs before running anything` };
  }
  if (membership.state === "redirected") {
    return {
      finish: [],
      undo: [],
      remaining: `the name "${name}" now points at ${membership.detail}; do NOT run node remove ${name} (it would remove that other entry); register this node under another name with --as`,
    };
  }
  if (state === "root-only" && observed.relationship === "another-root") {
    return {
      finish: [fromNode(`storybloq node link --force ${q(rootReal)}`)],
      undo: [fromRoot(`storybloq node remove ${q(name)}`)],
      remaining: `the node belongs to the orchestrator at ${observed.detail}; move it here with node link --force from the node, or remove this root's entry`,
    };
  }
  if (state === "root-only") {
    return {
      finish: [register, fromNode(`storybloq node link ${q(rootReal)}`)],
      undo: [fromRoot(`storybloq node remove ${q(name)}`)],
      remaining: "the node's pointer is not written yet",
    };
  }
  if (state === "node-only") {
    return {
      finish: [register],
      undo: [`remove the "orchestrator" key from ${q(nodeReal + "/.story/config.json")}`],
      remaining: "the root does not list the node, though the node points here",
    };
  }
  return { finish: [register], undo: [], remaining: "neither side is registered" };
}

// ---------------------------------------------------------------------------
// T-577 B: unregister
// ---------------------------------------------------------------------------

export interface RemovalOptions {
  readonly force?: boolean;
  readonly prune?: boolean;
}

export type RemovalCheck =
  | { readonly ok: true; readonly dependents: readonly string[]; readonly crossNodeRefs: readonly string[] }
  | { readonly ok: false; readonly reason: string; readonly dependents: readonly string[]; readonly crossNodeRefs: readonly string[] };

/**
 * The `node remove` eligibility rules, shared by `node remove` and `node
 * unregister` (T2: unregister runs them BEFORE touching the node, and again
 * at the removal). Nodes whose dependsOn names this node refuse unless
 * --force or --prune; tickets whose crossNodeBlockedBy names it refuse unless
 * --force.
 */
export function removalCheck(
  nodes: Readonly<Record<string, unknown>>,
  tickets: readonly { readonly crossNodeBlockedBy?: unknown }[],
  name: string,
  opts: RemovalOptions,
): RemovalCheck {
  const dependents: string[] = [];
  for (const [key, value] of Object.entries(nodes)) {
    if (key === name) continue;
    const deps = Array.isArray((value as { dependsOn?: unknown }).dependsOn) ? ((value as { dependsOn: string[] }).dependsOn) : [];
    if (deps.includes(name)) dependents.push(key);
  }
  const crossNodeRefs: string[] = [];
  const prefix = `${name}:`;
  for (const ticket of tickets) {
    const refs = Array.isArray(ticket.crossNodeBlockedBy) ? (ticket.crossNodeBlockedBy as string[]) : [];
    for (const ref of refs) if (ref.startsWith(prefix)) crossNodeRefs.push(`${displayIdOf(ticket as never)} -> ${ref}`);
  }
  const hasDependents = dependents.length > 0;
  const hasCrossNodeRefs = crossNodeRefs.length > 0;
  if ((hasDependents && !opts.force && !opts.prune) || (hasCrossNodeRefs && !opts.force)) {
    const issues: string[] = [];
    if (hasDependents) issues.push(`Nodes depending on "${name}": ${dependents.join(", ")}`);
    if (hasCrossNodeRefs) issues.push(`Tickets with crossNodeBlockedBy refs: ${crossNodeRefs.join(", ")}`);
    const hint = hasCrossNodeRefs
      ? "Use --force to remove anyway (dangling refs will remain)."
      : "Use --force to remove anyway, or --prune to remove and clean dependsOn references.";
    return { ok: false, reason: `Cannot remove node "${name}": ${issues.join(". ")}. ${hint}`, dependents, crossNodeRefs };
  }
  return { ok: true, dependents, crossNodeRefs };
}

/** The registry without `name`, with --prune cleaning dependsOn references to it. */
export function nodesWithout(nodes: Readonly<Record<string, unknown>>, name: string, prune: boolean): Record<string, unknown> {
  const updated: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(nodes)) {
    if (key === name) continue;
    const node = value as Record<string, unknown>;
    const deps = Array.isArray(node.dependsOn) ? (node.dependsOn as string[]) : [];
    updated[key] = prune && deps.includes(name) ? { ...node, dependsOn: deps.filter((d) => d !== name) } : node;
  }
  return updated;
}

export type UnregisterNodeStep = "unlinked" | "not-linked" | "skipped" | "refused" | "failed";
export type UnregisterRootStep = "removed" | "refused" | "failed" | "not-run";

export interface UnregisterResult {
  readonly ok: boolean;
  readonly name: string;
  readonly root: string;
  readonly node: string | null;
  /** True when nothing was registered under the name: an idempotent success. */
  readonly nothingRegistered: boolean;
  readonly steps: {
    readonly node: { readonly outcome: UnregisterNodeStep; readonly reason?: string };
    readonly root: { readonly outcome: UnregisterRootStep; readonly reason?: string };
  };
  readonly observed: Observation | null;
  readonly membership: { readonly state: Membership; readonly detail?: string };
  readonly warnings: readonly string[];
  readonly nodeFilesWritten: readonly string[];
  readonly remaining: string;
  readonly finish: readonly string[];
}

export type UnregisterOutcome = UnregisterResult | { readonly ok: false; readonly refused: string };

export interface UnregisterHooks {
  /** Runs after the node step, before the root removal (interleaving rows). */
  readonly betweenSteps?: () => Promise<void> | void;
  /** Passed to the unlink step's afterSnapshot seam (the drift row). */
  readonly duringUnlink?: () => Promise<void> | void;
}

/** The raw registry entry for `name`, by a bounded read (no lock). */
function readEntry(rootReal: string, name: string): { state: "listed"; path: string } | { state: "absent" } | { state: "unknown"; detail: string } {
  const path = join(rootReal, ".story", "config.json");
  let parsed: unknown;
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.size > NODE_CONFIG_MAX_BYTES) return { state: "unknown", detail: "the root's config is not a regular file of at most 1 MiB" };
    parsed = JSON.parse(readFileSync(path, "utf-8"));
  } catch {
    return { state: "unknown", detail: "the root's config cannot be read or parsed" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return { state: "unknown", detail: "the root's config is not an object" };
  const nodes = (parsed as Record<string, unknown>).nodes;
  if (nodes === undefined) return { state: "absent" };
  if (nodes === null || typeof nodes !== "object" || Array.isArray(nodes)) return { state: "unknown", detail: "the root's node registry is not an object" };
  if (!Object.hasOwn(nodes, name)) return { state: "absent" };
  const p = ((nodes as Record<string, unknown>)[name] as { path?: unknown } | null)?.path;
  return typeof p === "string" ? { state: "listed", path: p } : { state: "unknown", detail: `the entry "${name}" has no path` };
}

/**
 * T-577 B: `storybloq node unregister <name>`, run from the root.
 *
 * Sequence: the root's removal eligibility is checked under the ROOT lock
 * first (T2), so a node with dependents is refused before anything changes;
 * then the node's pointer is cleared under the NODE lock (only when it names
 * this root); then the entry is removed under the ROOT lock, after checking it
 * is still the entry captured at the start (T1: a name repointed to another
 * node in between is refused, never removed) and repeating the eligibility
 * check (a dependency added in between is reported with its repair options).
 * Like register, this is two separate writes to two boards and not atomic; a
 * crash between them leaves root-only with the node unlinked, which running
 * unregister again completes.
 */
export async function unregisterNode(
  rootPath: string,
  name: string,
  opts: RemovalOptions & { readonly rootOnly?: boolean } = {},
  hooks: UnregisterHooks = {},
): Promise<UnregisterOutcome> {
  const rootCheck = checkBoard(rootPath);
  if (!rootCheck.ok) return { ok: false, refused: `the root: ${rootCheck.reason}` };
  const root = rootCheck.id;
  const entry = readEntry(root.real, name);
  if (entry.state === "unknown") return { ok: false, refused: entry.detail };
  if (entry.state === "absent") {
    return {
      ok: true, name, root: root.real, node: null, nothingRegistered: true,
      steps: { node: { outcome: "skipped" }, root: { outcome: "not-run" } },
      observed: null, membership: { state: "absent" }, warnings: [], nodeFilesWritten: [],
      remaining: `nothing was registered under "${name}"`, finish: [],
    };
  }
  const snapshotPath = entry.path;
  const nodeReal = entryReal(root.real, { path: snapshotPath });
  const nodeCheck = nodeReal === undefined ? undefined : checkBoard(nodeReal);
  const node = nodeCheck?.ok ? nodeCheck.id : undefined;

  const sameBoard = (id: BoardIdentity, label: "root" | "node"): string | undefined => {
    const again = checkBoard(id.real);
    if (!again.ok) return `the ${label} changed: ${again.reason}`;
    if (again.id.dev !== id.dev || again.id.ino !== id.ino) return `the ${label}'s directory was replaced while unregistering`;
    return undefined;
  };

  /** Under the root lock: still an orchestrator, the entry still the snapshot, and the removal eligible. */
  const rootChecks = (config: Record<string, unknown>, tickets: readonly { crossNodeBlockedBy?: unknown }[]): { ok: true; nodes: Record<string, unknown> } | { ok: false; reason: string; conflict?: boolean } => {
    if (config.type !== "orchestrator") return { ok: false, reason: "this project is not a federation root" };
    const changed = sameBoard(root, "root");
    if (changed) return { ok: false, reason: changed };
    const nodes = (config.nodes ?? {}) as Record<string, unknown>;
    if (!Object.hasOwn(nodes, name)) return { ok: false, reason: `the entry "${name}" was removed by another command` };
    const now = (nodes[name] as { path?: unknown } | null)?.path;
    if (now !== snapshotPath) return { ok: false, reason: `the entry "${name}" was replaced (it now names ${String(now)}); it was not removed` };
    // Y2: the same string can name a different repository (a retargeted link,
    // a directory replaced at the same path). When the target was reachable at
    // the start, its CURRENT canonical target and directory identity must be
    // the captured ones. A target unreachable from the start (--root-only) is
    // bound by the path string alone, as captured.
    if (node) {
      const target = entryReal(root.real, { path: now });
      let same = false;
      if (target === node.real) {
        try {
          const st = statSync(target);
          same = st.dev === node.dev && st.ino === node.ino;
        } catch {
          same = false;
        }
      }
      if (!same) return { ok: false, reason: `the entry "${name}" now identifies a different directory (${target ?? "unresolvable"}) than when unregister started; it was not removed` };
    }
    const check = removalCheck(nodes, tickets, name, opts);
    if (!check.ok) return { ok: false, reason: check.reason, conflict: true };
    return { ok: true, nodes };
  };

  // T2: eligibility first, under the root lock, before the node is touched.
  let pre: { ok: true } | { ok: false; reason: string } = { ok: false, reason: "did not run" };
  await withProjectLock(root.real, { strict: false }, async ({ state }) => {
    const r = rootChecks(state.config as unknown as Record<string, unknown>, state.tickets as never);
    pre = r.ok ? { ok: true } : { ok: false, reason: r.reason };
  });
  if (!pre.ok) return { ok: false, refused: `nothing changed: ${pre.reason}` };

  // The node step.
  const warnings: string[] = [];
  const written: string[] = [];
  let nodeStep: { outcome: UnregisterNodeStep; reason?: string };
  const relationship = node ? observeRelationship(node.real, root.real) : undefined;
  if (!node || relationship?.relationship === "unknown") {
    const why = !node ? (nodeCheck && !nodeCheck.ok ? nodeCheck.reason : `the node path ${snapshotPath} cannot be resolved`) : relationship?.detail ?? "the node's pointer cannot be read";
    if (!opts.rootOnly) return { ok: false, refused: `nothing changed: the node cannot be reached or read (${why}); pass --root-only to remove only this root's entry` };
    nodeStep = { outcome: "skipped", reason: why };
    warnings.push("the node was not reached: any pointer left there keeps its upward reads active until `storybloq node unlink` runs in the node");
  } else if (relationship?.relationship === "another-root") {
    if (!opts.rootOnly) return { ok: false, refused: `nothing changed: the node belongs to the orchestrator at ${relationship.detail}; pass --root-only to remove only this root's entry` };
    nodeStep = { outcome: "skipped", reason: `the node belongs to ${relationship.detail}` };
  } else if (relationship?.relationship === "unlinked") {
    nodeStep = { outcome: "not-linked" };
  } else if (opts.rootOnly) {
    nodeStep = { outcome: "skipped", reason: "--root-only" };
    warnings.push("the node still points here: its upward reads stay active until `storybloq node unlink` runs in the node");
  } else {
    try {
      const sameBoth = (): string | undefined => sameBoard(root, "root") ?? sameBoard(node, "node");
      const r = await runOutsideBoardWriteContext(() => clearOrchestratorPointer(node.real, { expectedRoot: root.real, checkInLock: sameBoth, ...(hooks.duringUnlink ? { afterSnapshot: hooks.duringUnlink } : {}) }));
      if (r.ok) {
        nodeStep = { outcome: r.unchanged ? "not-linked" : "unlinked" };
        if (!r.unchanged) written.push(join(node.real, ".story", "config.json"));
      } else {
        nodeStep = { outcome: "refused", reason: r.reason };
      }
    } catch (err: unknown) {
      nodeStep = { outcome: "failed", reason: err instanceof Error ? err.message : String(err) };
    }
  }

  // The root step runs only when the node no longer points here (or --root-only).
  let rootStep: { outcome: UnregisterRootStep; reason?: string } = { outcome: "not-run" };
  if (nodeStep.outcome !== "refused" && nodeStep.outcome !== "failed") {
    await hooks.betweenSteps?.();
    try {
      await withProjectLock(root.real, { strict: false }, async ({ state }) => {
        const config = state.config as unknown as Record<string, unknown>;
        const r = rootChecks(config, state.tickets as never);
        if (!r.ok) {
          rootStep = { outcome: "refused", reason: r.conflict ? `${r.reason} (the node step already ran; repair with --prune or --force, or re-link the node with \`storybloq node link ${root.real}\`)` : r.reason };
          return;
        }
        await writeConfigUnlocked({ ...config, nodes: nodesWithout(r.nodes, name, opts.prune === true) } as unknown as Config, root.real);
        rootStep = { outcome: "removed" };
      });
    } catch (err: unknown) {
      rootStep = { outcome: "failed", reason: err instanceof Error ? err.message : String(err) };
    }
  }

  const membership = observeMembership(root.real, name, node?.real ?? nodeReal ?? "");
  const observed = node ? observeRelationship(node.real, root.real) : null;
  // Y1: success needs an AFFIRMATIVE detached observation of the node; a node
  // that is missing or unreadable is accepted only under explicit --root-only.
  const affirmative = observed !== null && observed.relationship === "unlinked";
  const ok = membership.state === "absent" && rootStep.outcome === "removed" && (affirmative || opts.rootOnly === true);
  let remaining = "nothing";
  const finish: string[] = [];
  if (!ok) {
    if (membership.state === "listed" && observed?.relationship === "unlinked") {
      remaining = "root-only: the node no longer points here but this root still lists it";
      if (rootStep.outcome !== "refused") finish.push(`storybloq node unregister ${shellQuote(name)}   (from ${shellQuote(root.real)})`);
    } else if (membership.state === "absent" && rootStep.outcome === "removed") {
      remaining = `this root's entry was removed, but the node's state could not be confirmed (node: ${observed?.relationship ?? "not reached"}${observed?.detail ? `, ${observed.detail}` : ""}); check its .story/config.json and run \`storybloq node unlink\` there if it still points here`;
    } else if (membership.state === "redirected") {
      remaining = `the name "${name}" now points at ${membership.detail}; it was not removed`;
    } else {
      remaining = `observed: root entry ${membership.state}, node ${observed?.relationship ?? "not reached"}`;
    }
  }
  return {
    ok, name, root: root.real, node: node?.real ?? nodeReal ?? null, nothingRegistered: false,
    steps: { node: nodeStep, root: rootStep }, observed, membership, warnings, nodeFilesWritten: written, remaining, finish,
  };
}
