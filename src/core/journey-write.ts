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
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Config } from "../models/config.js";
import { JOURNEY_NOTES_MAX_BYTES, JOURNEY_SCOPES, JourneySchema, type Journey, type JourneyScope } from "../models/journey.js";
import type { Ticket } from "../models/ticket.js";
import { recordBoardTarget } from "./board-write-recorder.js";
import { generateCanonicalId } from "./canonical-id.js";
import { ProjectLoaderError } from "./errors.js";
import { isActiveJourney, journeyTitleKey, loadJourneys, lookupJourney } from "./journeys.js";
import { localDateOf } from "./local-date.js";
import { ownerLineProblem } from "./owner-fields.js";
import { atomicCreate, atomicWrite, guardPath, serializeJSON, withProjectLock } from "./project-loader.js";
import { currentCliVersion, isTeamModeConfig, meetsVersionMinimum } from "./team-capabilities.js";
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
export function assertJourneyWrite(root: string, config: Config, deps: JourneyWriteDeps = {}): void {
  if (!isTeamModeConfig(config)) return;
  const gaps: string[] = [];
  const running = deps.running === undefined ? currentCliVersion() : deps.running;
  const fence = journeyFenceProblem((config as Record<string, unknown>).journeyMinCliVersion, running);
  if (fence !== null) gaps.push(fence);
  if (!hasJourneyGitattributes(join(root, ".story"))) {
    gaps.push("the tracked .story/.gitattributes has no journey block (journeys/*.json merge=binary); run storybloq team setup");
  }
  const reg = mergeDriverRegistration(root, ".story/journeys/probe.json", [MERGE_DRIVER_V6_NAME], deps.git ?? gitRead);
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

function checkTitle(title: string, others: readonly Journey[]): void {
  const problem = ownerLineProblem(title);
  if (problem !== null) refuse(`journey title is not usable: ${problem}`);
  const key = journeyTitleKey(title);
  const clash = others.filter((j) => isActiveJourney(j) && journeyTitleKey(j.title) === key);
  if (clash.length > 0) refuse(`another active journey already has this title (${clash.map((j) => j.id).join(", ")}); titles must be unique`);
}

function checkScope(scope: string): JourneyScope {
  if (!(JOURNEY_SCOPES as readonly string[]).includes(scope)) refuse(`scope must be one of ${JOURNEY_SCOPES.join(", ")}`);
  return scope as JourneyScope;
}

function checkNotes(notes: string): void {
  if (Buffer.byteLength(notes, "utf-8") > JOURNEY_NOTES_MAX_BYTES) refuse(`notes are over ${JOURNEY_NOTES_MAX_BYTES} bytes`);
}

/** Every journey on disk must have been read: a partial scan cannot check titles or ids. */
function completeJourneys(root: string): readonly Journey[] {
  const load = loadJourneys(root);
  if (load.incomplete !== null) refuse(`the journey scan stopped early (${load.incomplete}); fix .story/journeys before writing`);
  const unreadable = load.warnings.filter((w) => w.reason !== "conflict");
  if (unreadable.length > 0) refuse(`${unreadable.length} journey file(s) are unreadable; fix them (storybloq validate) before writing`);
  return load.journeys;
}

async function writeJourneyFile(root: string, journey: Journey, create: boolean): Promise<void> {
  const parsed = JourneySchema.parse(journey);
  const story = resolve(root, ".story");
  const target = join(story, "journeys", `${parsed.id}.json`);
  await mkdir(join(story, "journeys"), { recursive: true });
  await guardPath(target, story);
  const content = serializeJSON(parsed);
  if (create) await atomicCreate(target, content);
  else await atomicWrite(target, content);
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
    assertJourneyWrite(root, state.config, deps);
    const journeys = completeJourneys(root);
    const title = input.title.trim();
    checkTitle(title, journeys);
    const scope = checkScope(input.scope);
    if (input.notes !== undefined) checkNotes(input.notes);
    const children = normalise((input.children ?? []).map((r) => resolveChildRef(state.tickets, r)));
    const taken = new Set(journeys.map((j) => j.id));
    let id = generateCanonicalId("j");
    for (let i = 0; taken.has(id) || existsSync(join(root, ".story", "journeys", `${id}.json`)); i++) {
      if (i > 16) refuse("could not mint a journey id");
      id = generateCanonicalId("j");
    }
    const journey: Journey = { id, title, scope, children, ...(input.notes !== undefined ? { notes: input.notes } : {}), createdDate: localDateOf(new Date()) };
    await writeJourneyFile(root, journey, true);
    publishTrackedAttributes(root, state.config, deps.git ?? gitRead);
    created = journey;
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
    assertJourneyWrite(root, state.config, deps);
    // A journey carrying recorded merge conflicts is resolved first, never edited around.
    const file = join(root, ".story", "journeys", `${ref.trim()}.json`);
    if (/^j-/.test(ref.trim()) && existsSync(file)) {
      let raw: unknown;
      try { raw = JSON.parse(readFileSync(file, "utf-8")); } catch { raw = null; }
      const c = (raw as Record<string, unknown> | null)?._conflicts;
      if (Array.isArray(c) && c.length > 0) refuse(`${ref.trim()} has unresolved merge conflicts; run storybloq resolve ${ref.trim()} first`);
    }
    const journeys = completeJourneys(root);
    const found = lookupJourney(journeys, ref, true);
    if (found.kind !== "ok") refuse(found.kind === "ambiguous" ? `"${ref}" matches more than one journey; use its id` : `journey "${ref}" not found`);
    const current = (found as { journey: Journey }).journey;
    const next: Record<string, unknown> = { ...current };
    if (input.title !== undefined) {
      const title = input.title.trim();
      checkTitle(title, journeys.filter((j) => j.id !== current.id));
      next.title = title;
    }
    if (input.scope !== undefined) next.scope = checkScope(input.scope);
    if (input.notes !== undefined) {
      checkNotes(input.notes);
      next.notes = input.notes;
    }
    if (input.lifecycle !== undefined) {
      if (!["active", "archived", "deleted"].includes(input.lifecycle)) refuse("lifecycle must be one of active, archived, deleted");
      if (input.lifecycle === "active" && !isActiveJourney(current)) checkTitle(String(next.title), journeys.filter((j) => j.id !== current.id));
      next.lifecycle = input.lifecycle;
    }
    let children = [...current.children];
    for (const r of input.removeChildren ?? []) {
      // Exact STORED id: works when the ticket is missing, excluded or renamed.
      if (!children.includes(r)) refuse(`${JSON.stringify(r)} is not a stored child of this journey (remove takes the exact stored id)`);
      children = children.filter((c) => c !== r);
    }
    for (const r of input.addChildren ?? []) children.push(resolveChildRef(state.tickets, r));
    next.children = normalise(children);
    await writeJourneyFile(root, next as Journey, false);
    publishTrackedAttributes(root, state.config, deps.git ?? gitRead);
    updated = next as Journey;
  });
  return updated!;
}

/**
 * T-572 B: writes a journey after `storybloq resolve` (under the caller's
 * conflict-resolution lock). The result must load: schema-valid, children a
 * list of strings, deduplicated and sorted. Remaining `_conflicts` are kept.
 */
export async function writeResolvedJourney(root: string, journey: Record<string, unknown>): Promise<void> {
  const children = journey.children;
  if (!Array.isArray(children) || !children.every((c) => typeof c === "string")) refuse("the resolved journey has no children list of ticket ids; nothing written");
  // `resolveConflicts` already drops an emptied `_conflicts`; what is left is kept as is.
  const next = { ...journey, children: normalise(children as string[]) } as Record<string, unknown>;
  const parsed = JourneySchema.safeParse(next);
  if (!parsed.success) refuse(`the chosen side leaves the journey invalid (${parsed.error!.issues.map((i) => i.path.join(".") || "(root)").join(", ")}); pick the other side or supply --value`);
  await writeJourneyFile(root, next as Journey, false);
}
