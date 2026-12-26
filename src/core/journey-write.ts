/**
 * T-572 B: journey writes (create, update) and the journey write guard.
 *
 * Every write runs under the board lock. Child references given on the CLI
 * resolve there, once, to the ticket's STABLE id (its canonical `id` field);
 * a display id is never stored. `--remove-child` takes the exact STORED id,
 * so a child whose ticket is gone can still be removed. Children are
 * deduplicated and sorted before every write.
 *
 * On a team board a journey write first passes `assertJourneyWrite`: the
 * top-level `journeyMinCliVersion` fence (release minimum <= value <= the
 * running CLI), the tracked `merge=binary` block, and this clone's v6
 * registration with the exact driver command. Any gap refuses the write and
 * names the fix. Off team mode there is no guard.
 */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Config } from "../models/config.js";
import { JOURNEY_NOTES_MAX_BYTES, JOURNEY_SCOPES, JourneySchema, type Journey, type JourneyScope } from "../models/journey.js";
import type { Ticket } from "../models/ticket.js";
import { recordBoardTarget, recordPrimaryTarget } from "./board-write-recorder.js";
import { generateCanonicalId } from "./canonical-id.js";
import { ProjectLoaderError } from "./errors.js";
import { JOURNEY_FILE_MAX_BYTES, isActiveJourney, journeyTitleKey, loadJourneys, lookupJourney } from "./journeys.js";
import { localDateOf } from "./local-date.js";
import { ownerLineProblem } from "./owner-fields.js";
import { atomicCreate, atomicWrite, guardPath, serializeJSON, withProjectLock } from "./project-loader.js";
import { currentCliVersion, isTeamModeConfig, meetsVersionMinimum } from "./team-capabilities.js";
import { JOURNEY_CANONICAL_ID_REGEX } from "../models/types.js";
import { MERGE_DRIVER_V6_NAME, gitRead, hasJourneyGitattributes, mergeDriverRegistration, type GitRead } from "./team-setup.js";
import { ticketRefNormalizer } from "./ticket-counts.js";

/** The first release that writes journeys. A team board's fence must be at least this. */
export const JOURNEY_MIN_CLI_VERSION = "1.20.0";
export const JOURNEY_FENCE_FIX = "storybloq team config set journeyMinCliVersion <version>";

export interface JourneyWriteDeps {
  /** The running CLI version; injected by rows, else the build's own. */
  readonly running?: string | null;
  readonly git?: GitRead;
}

const refuse = (message: string): never => {
  throw new ProjectLoaderError("invalid_input", message);
};

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Why `value` (the stored top-level `journeyMinCliVersion`) does not admit a
 * journey write by a CLI at `running`, or null. Missing, malformed, below the
 * release minimum, or above the running version all fail closed.
 */
export function journeyFenceProblem(value: unknown, running: string | null | undefined): string | null {
  if (value === undefined) return `journeyMinCliVersion is not set (run ${JOURNEY_FENCE_FIX}, at least ${JOURNEY_MIN_CLI_VERSION})`;
  if (typeof value !== "string" || !SEMVER.test(value.trim())) return `journeyMinCliVersion is malformed (${JSON.stringify(value)}); run ${JOURNEY_FENCE_FIX}`;
  if (!meetsVersionMinimum(value, JOURNEY_MIN_CLI_VERSION)) return `journeyMinCliVersion ${value} is below ${JOURNEY_MIN_CLI_VERSION}, the first release that writes journeys; run ${JOURNEY_FENCE_FIX}`;
  if (typeof running !== "string" || !meetsVersionMinimum(running, value)) {
    return `this storybloq (${running ?? "unknown version"}) is older than journeyMinCliVersion ${value}; update storybloq`;
  }
  return null;
}

/**
 * The journey write guard. Off team mode it does nothing. On a team board it
 * refuses unless every check passes, naming each gap and its fix.
 */
/**
 * `journeyId` is the journey about to be written: its own path is what git is
 * asked about (one check-attr plus one config read), so a per-file or
 * `j-*.json` rule that would text-merge it is caught.
 */
export function assertJourneyWrite(root: string, config: Config, deps: JourneyWriteDeps, journeyId: string): void {
  if (!isTeamModeConfig(config)) return;
  const gaps: string[] = [];
  const running = deps.running === undefined ? currentCliVersion() : deps.running;
  const fence = journeyFenceProblem((config as Record<string, unknown>).journeyMinCliVersion, running);
  if (fence !== null) gaps.push(fence);
  if (!hasJourneyGitattributes(join(root, ".story"))) {
    gaps.push("the tracked .story/.gitattributes has no journey block (journeys/*.json merge=binary); run storybloq team setup");
  }
  if (!JOURNEY_CANONICAL_ID_REGEX.test(journeyId)) refuse(`not a journey id: ${JSON.stringify(journeyId)}`);
  const reg = mergeDriverRegistration(root, `.story/journeys/${journeyId}.json`, [MERGE_DRIVER_V6_NAME], deps.git ?? gitRead);
  if (!reg.ok) gaps.push(reg.message);
  if (gaps.length > 0) refuse(`journey writes are not ready on this team board: ${gaps.join("; ")}`);
}

/**
 * The tracked attributes file is part of what a journey write publishes until
 * it is committed: recorded as a target so `--commit` includes it and the git
 * report names it. A clean, committed file is not recorded.
 */
function publishTrackedAttributes(root: string, config: Config, git: GitRead): void {
  if (!isTeamModeConfig(config)) return;
  const path = join(root, ".story", ".gitattributes");
  let dirty = true;
  try {
    dirty = git(["status", "--porcelain", "--", ".story/.gitattributes"], root).trim() !== "";
  } catch {
    dirty = true;
  }
  if (dirty && existsSync(path)) recordBoardTarget(path, "write");
}

/** A CLI child reference resolved to exactly one ticket's stable id, or refused by name. */
export function resolveChildRef(tickets: readonly Ticket[], ref: string): string {
  const stable = ticketRefNormalizer(tickets)(ref.trim());
  if (tickets.some((t) => t.id === stable)) return stable;
  return refuse(`child ${JSON.stringify(ref)} is not exactly one ticket (unknown, or an ambiguous display id)`);
}

const normalise = (xs: readonly string[]): string[] => [...new Set(xs)].sort();

/** Most children one journey may hold (the read side shows 50 per array and counts the rest). */
export const JOURNEY_CHILDREN_MAX = 1000;

function checkScope(scope: string): JourneyScope {
  if (!(JOURNEY_SCOPES as readonly string[]).includes(scope)) refuse(`scope must be one of ${JOURNEY_SCOPES.join(", ")}`);
  return scope as JourneyScope;
}

/**
 * The journeys a write is checked against, from ONE bounded scan: the clean
 * ones and the schema-valid conflicted ones. A partial scan or an unreadable
 * file refuses: titles and ids cannot be checked against what was not read.
 */
export interface JourneyWriteScan {
  readonly clean: readonly Journey[];
  readonly conflicted: readonly Journey[];
}

export function journeyWriteScan(root: string): JourneyWriteScan {
  const load = loadJourneys(root);
  if (load.incomplete !== null) refuse(`the journey scan stopped early (${load.incomplete}); fix .story/journeys before writing`);
  const unreadable = load.warnings.filter((w) => w.reason !== "conflict");
  if (unreadable.length > 0) refuse(`${unreadable.length} journey file(s) are unreadable; fix them (storybloq validate) before writing`);
  return { clean: load.journeys, conflicted: load.conflicted ?? [] };
}

const isTitleConflict = (c: unknown): c is { ours?: unknown; theirs?: unknown } => {
  const e = c as { field?: unknown; fieldPath?: unknown } | null;
  return e !== null && typeof e === "object" && (e.field === "title" || e.fieldPath === "/title" || e.fieldPath === "title");
};

/**
 * The title keys another journey reserves: an active journey's own title, and
 * for a conflicted one whose title is the conflicted field, BOTH candidates.
 * Conflicted journeys count: resolving an unrelated conflict must never leave
 * two active journeys with one title.
 */
function reservedTitles(j: Journey): string[] {
  if (!isActiveJourney(j)) return [];
  const keys = [journeyTitleKey(j.title)];
  const pending = (j as Record<string, unknown>)._conflicts;
  if (Array.isArray(pending)) {
    for (const c of pending) {
      if (!isTitleConflict(c)) continue;
      for (const v of [c.ours, c.theirs]) if (typeof v === "string") keys.push(journeyTitleKey(v));
    }
  }
  return keys;
}

export interface JourneyWriteGate {
  readonly root: string;
  readonly config: Config;
  readonly deps: JourneyWriteDeps;
  readonly scan: JourneyWriteScan;
}

/**
 * THE journey file writer. Every writer (create, update, resolve) passes
 * through here, under its lock: the team guard, the scan the caller took
 * under the same lock, field validation (title when it is new, changed or
 * reactivated; scope, lifecycle and children through the schema; notes and
 * children bounds), title uniqueness against every other journey including
 * conflicted ones, and the loader's file ceiling on the exact bytes. Any
 * refusal writes nothing. A structural row pins that no other src file
 * writes under .story/journeys.
 */
export async function writeJourneyChecked(gate: JourneyWriteGate, next: Record<string, unknown>, prev: Journey | null): Promise<Journey> {
  // Identity first: an existing journey is rewritten only at its own id (the scan already
  // guarantees its file name equals that id), never moved onto another journey's file.
  if (prev !== null && next.id !== prev.id) refuse(`a journey's id cannot change (${prev.id} -> ${JSON.stringify(next.id)}); nothing written`);
  if (typeof next.id !== "string") refuse("the journey has no id; nothing written");
  assertJourneyWrite(gate.root, gate.config, gate.deps, next.id as string);
  const children = next.children;
  if (!Array.isArray(children) || !children.every((c) => typeof c === "string")) refuse("the journey has no children list of ticket ids; nothing written");
  if ((children as string[]).length > JOURNEY_CHILDREN_MAX) refuse(`a journey holds at most ${JOURNEY_CHILDREN_MAX} children`);
  const candidate = { ...next, children: normalise(children as string[]) };
  const parsed = JourneySchema.safeParse(candidate);
  if (!parsed.success) refuse(`the journey would be invalid (${parsed.error!.issues.map((i) => i.path.join(".") || "(root)").join(", ")}); nothing written`);
  const journey = parsed.data!;
  if (journey.notes !== undefined && Buffer.byteLength(journey.notes, "utf-8") > JOURNEY_NOTES_MAX_BYTES) refuse(`notes are over ${JOURNEY_NOTES_MAX_BYTES} bytes`);
  const titleIsNew = prev === null || prev.title !== journey.title || (!isActiveJourney(prev) && isActiveJourney(journey));
  if (titleIsNew) {
    const problem = ownerLineProblem(journey.title);
    if (problem !== null) refuse(`journey title is not usable: ${problem}`);
  }
  if (isActiveJourney(journey)) {
    const key = journeyTitleKey(journey.title);
    const others = [...gate.scan.clean, ...gate.scan.conflicted].filter((j) => j.id !== journey.id);
    const clash = others.filter((j) => reservedTitles(j).includes(key));
    if (clash.length > 0) refuse(`another active journey already has or may get this title (${clash.map((j) => j.id).join(", ")}); titles must be unique`);
  }
  const content = serializeJSON(journey);
  if (Buffer.byteLength(content, "utf-8") > JOURNEY_FILE_MAX_BYTES) refuse(`the journey would be ${Buffer.byteLength(content, "utf-8")} bytes, over the ${JOURNEY_FILE_MAX_BYTES}-byte file limit; nothing written`);
  const story = resolve(gate.root, ".story");
  const target = join(story, "journeys", `${journey.id}.json`);
  await mkdir(join(story, "journeys"), { recursive: true });
  await guardPath(target, story);
  recordPrimaryTarget(target);
  if (prev === null) await atomicCreate(target, content);
  else await atomicWrite(target, content);
  publishTrackedAttributes(gate.root, gate.config, gate.deps.git ?? gitRead);
  return journey;
}

export interface JourneyCreateInput {
  readonly title: string;
  readonly scope: string;
  readonly children?: readonly string[];
  readonly notes?: string;
}

export async function createJourney(root: string, input: JourneyCreateInput, deps: JourneyWriteDeps = {}): Promise<Journey> {
  let created: Journey | undefined;
  await withProjectLock(root, { strict: true }, async ({ state }) => {
    const scan = journeyWriteScan(root);
    const scope = checkScope(input.scope);
    const children = (input.children ?? []).map((r) => resolveChildRef(state.tickets, r));
    const taken = new Set([...scan.clean, ...scan.conflicted].map((j) => j.id));
    let id = generateCanonicalId("j");
    for (let i = 0; taken.has(id) || existsSync(join(root, ".story", "journeys", `${id}.json`)); i++) {
      if (i > 16) refuse("could not mint a journey id");
      id = generateCanonicalId("j");
    }
    created = await writeJourneyChecked({ root, config: state.config, deps, scan }, {
      id, title: input.title.trim(), scope, children, ...(input.notes !== undefined ? { notes: input.notes } : {}), createdDate: localDateOf(new Date()),
    }, null);
  });
  return created!;
}

export interface JourneyUpdateInput {
  readonly title?: string;
  readonly scope?: string;
  readonly addChildren?: readonly string[];
  readonly removeChildren?: readonly string[];
  readonly notes?: string;
  readonly lifecycle?: string;
}

export async function updateJourney(root: string, ref: string, input: JourneyUpdateInput, deps: JourneyWriteDeps = {}): Promise<Journey> {
  let updated: Journey | undefined;
  await withProjectLock(root, { strict: true }, async ({ state }) => {
    const scan = journeyWriteScan(root);
    // A journey carrying recorded merge conflicts is resolved first, never edited around. Found through the scan only: no direct file access.
    const held = lookupJourney(scan.conflicted, ref.trim(), true);
    if (held.kind === "ok") refuse(`${held.journey.id} has unresolved merge conflicts; run storybloq resolve ${held.journey.id} first`);
    const found = lookupJourney(scan.clean, ref.trim(), true);
    if (found.kind !== "ok") refuse(found.kind === "ambiguous" ? `"${ref}" matches more than one journey; use its id` : `journey "${ref}" not found`);
    const current = (found as { journey: Journey }).journey;
    const next: Record<string, unknown> = { ...current };
    if (input.title !== undefined) next.title = input.title.trim();
    if (input.scope !== undefined) next.scope = checkScope(input.scope);
    if (input.notes !== undefined) next.notes = input.notes;
    if (input.lifecycle !== undefined) {
      if (!["active", "archived", "deleted"].includes(input.lifecycle)) refuse("lifecycle must be one of active, archived, deleted");
      next.lifecycle = input.lifecycle;
    }
    let children = [...current.children];
    for (const r of input.removeChildren ?? []) {
      // Exact STORED id: works when the ticket is missing, excluded or renamed.
      if (!children.includes(r)) refuse(`${JSON.stringify(r)} is not a stored child of this journey (remove takes the exact stored id)`);
      children = children.filter((c) => c !== r);
    }
    for (const r of input.addChildren ?? []) children.push(resolveChildRef(state.tickets, r));
    next.children = children;
    updated = await writeJourneyChecked({ root, config: state.config, deps, scan }, next, current);
  });
  return updated!;
}

/**
 * T-572 B: the journey write after `storybloq resolve`, under the caller's
 * conflict-resolution lock, with the config it loaded. The same gate as
 * update: guard, scan, validation, title uniqueness, size. Remaining
 * `_conflicts` are kept (`resolveConflicts` drops an emptied list).
 */
export async function writeResolvedJourney(root: string, config: Config, before: Journey, journey: Record<string, unknown>, deps: JourneyWriteDeps = {}): Promise<void> {
  const scan = journeyWriteScan(root);
  await writeJourneyChecked({ root, config, deps, scan }, journey, before);
}
