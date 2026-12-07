/**
 * T-572 first slice: reading journeys, resolving them, projecting them over
 * this board's tickets, and deriving an honest owner-facing state.
 *
 * Journeys are read here, by the journey commands and validate, and are not
 * part of ProjectState in this slice. Nothing in this file writes.
 */
import { lstatSync, opendirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { JourneySchema, type Journey } from "../models/journey.js";
import { JOURNEY_CANONICAL_ID_REGEX } from "../models/types.js";
import type { Ticket } from "../models/ticket.js";
import { mdFieldMax } from "../cli/commands/watch.js";
import { readBoundedFileDetailed } from "./bounded-read.js";
import { isActiveLifecycle, type ProjectState } from "./project-state.js";
import { hasOwnerCheckpoint } from "./owner-checkpoint.js";
import { isEffectivelyWithdrawn } from "./resolution-kind.js";
import { derivesComplete, ticketRefNormalizer } from "./ticket-counts.js";

/** Most bytes one journey file may hold. */
export const JOURNEY_FILE_MAX_BYTES = 256 * 1024;
/** Directory entries examined, journeys accepted, and bytes read, per load. */
export const JOURNEY_SCAN_BUDGET = { entries: 5000, journeys: 2000, bytes: 16 * 1024 * 1024 };

export interface JourneyLoadWarning {
  readonly file: string;
  readonly reason: "read" | "parse" | "schema" | "filename" | "containment" | "conflict";
  readonly message: string;
}

export interface JourneyLoad {
  /** Journeys that loaded. */
  readonly journeys: readonly Journey[];
  /** T-572 B: journeys a merge left with `_conflicts`: never read as clean, listed and resolved by `conflicts` / `resolve`. */
  readonly conflicted?: readonly Journey[];
  readonly warnings: readonly JourneyLoadWarning[];
  /** Null when every entry was examined; otherwise the budget that stopped the scan. */
  readonly incomplete: null | "entries" | "journeys" | "bytes" | "directory";
}

const isRealDir = (p: string): boolean => {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
};

/**
 * Reads `.story/journeys/*.json` under the canonical project root. `.story` and
 * `journeys` must be real directories, and each entry a regular file whose
 * resolved target is exactly its expected path; anything else is a warning.
 * Enumeration is incremental and bounded (JOURNEY_SCAN_BUDGET); a reached
 * budget marks the load incomplete. A bad file is a warning, never fatal.
 */
export function loadJourneys(root: string, budget = JOURNEY_SCAN_BUDGET): JourneyLoad {
  const warnings: JourneyLoadWarning[] = [];
  let canon: string;
  try {
    canon = realpathSync(root);
  } catch (err) {
    return { journeys: [], warnings: [{ file: ".story", reason: "read", message: `cannot resolve the project root: ${(err as Error).message}` }], incomplete: "directory" };
  }
  const story = join(canon, ".story");
  const dir = join(story, "journeys");
  // Empty and complete only when the directory is truly absent (ENOENT on lstat): a dangling symlink is not absence.
  let absent = false;
  try {
    lstatSync(dir);
  } catch (err) {
    absent = (err as NodeJS.ErrnoException).code === "ENOENT";
  }
  if (absent && isRealDir(story)) return { journeys: [], warnings, incomplete: null };
  if (!isRealDir(story) || !isRealDir(dir)) {
    return { journeys: [], warnings: [{ file: ".story/journeys", reason: "containment", message: "not a real directory under the project root (a symlink or another file type); no journey is read" }], incomplete: "directory" };
  }
  const names: string[] = [];
  let incomplete: JourneyLoad["incomplete"] = null;
  let handle;
  try {
    handle = opendirSync(dir);
  } catch (err) {
    return { journeys: [], warnings: [{ file: ".story/journeys", reason: "read", message: `cannot list journeys: ${(err as Error).message}` }], incomplete: "directory" };
  }
  try {
    let entries = 0;
    for (let e = handle.readSync(); e !== null; e = handle.readSync()) {
      if (++entries > budget.entries) { incomplete = "entries"; break; }
      if (e.name.endsWith(".json")) names.push(e.name);
    }
  } finally {
    handle.closeSync();
  }
  names.sort();
  const journeys: Journey[] = [];
  const conflicted: Journey[] = [];
  let bytes = 0;
  for (const name of names) {
    const file = `.story/journeys/${name}`;
    const path = join(dir, name);
    let st;
    try {
      st = lstatSync(path);
    } catch (err) {
      warnings.push({ file, reason: "read", message: `cannot read: ${(err as Error).message}` });
      continue;
    }
    if (!st.isFile()) { warnings.push({ file, reason: "containment", message: "not a regular file (a symlink or another type); not read" }); continue; }
    if (journeys.length >= budget.journeys) { incomplete = "journeys"; break; }
    if (bytes + st.size > budget.bytes) { incomplete = "bytes"; break; }
    const read = readBoundedFileDetailed(path, JOURNEY_FILE_MAX_BYTES);
    if (read.kind !== "ok") {
      warnings.push({ file, reason: "read", message: read.kind === "absent" ? "vanished while reading" : `cannot read: ${read.reason}` });
      continue;
    }
    if (read.target !== path) { warnings.push({ file, reason: "containment", message: "resolves outside its expected path; not read" }); continue; }
    bytes += read.bytes.length;
    let raw: unknown;
    try {
      raw = JSON.parse(read.text);
    } catch (err) {
      warnings.push({ file, reason: "parse", message: `not valid JSON: ${(err as Error).message}` });
      continue;
    }
    const parsed = JourneySchema.safeParse(raw);
    if (!parsed.success) {
      warnings.push({ file, reason: "schema", message: `fails the journey schema: ${parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ")}` });
      continue;
    }
    // A file's name must equal its id, so two files can never claim one id.
    if (`${parsed.data.id}.json` !== name) { warnings.push({ file, reason: "filename", message: "the file name does not match its id" }); continue; }
    // A merge that recorded a disagreement leaves `_conflicts`; such a journey is never read as clean.
    const pending = (parsed.data as Record<string, unknown>)._conflicts;
    if (Array.isArray(pending) && pending.length > 0) {
      warnings.push({ file, reason: "conflict", message: `${pending.length} unresolved merge conflict(s); not read until resolved (storybloq resolve ${parsed.data.id})` });
      conflicted.push(parsed.data);
      continue;
    }
    journeys.push(parsed.data);
  }
  return { journeys, warnings, incomplete, conflicted };
}

export const isActiveJourney = (j: Journey): boolean => j.lifecycle === undefined || j.lifecycle === "active";

/** Title key for lookup: trimmed and case-folded. */
export const journeyTitleKey = (t: string): string => t.trim().toLocaleLowerCase("en-US");

export type JourneyLookup =
  | { readonly kind: "ok"; readonly journey: Journey }
  | { readonly kind: "not-found" }
  /** The scan was incomplete, so absence or uniqueness cannot be shown. */
  | { readonly kind: "unknown" }
  | { readonly kind: "ambiguous"; readonly matches: readonly Journey[] };

/** By exact hash (any lifecycle), else by a title matching exactly one ACTIVE journey. */
export function lookupJourney(journeys: readonly Journey[], ref: string, complete = true): JourneyLookup {
  if (JOURNEY_CANONICAL_ID_REGEX.test(ref)) {
    const j = journeys.find((x) => x.id === ref);
    return j ? { kind: "ok", journey: j } : complete ? { kind: "not-found" } : { kind: "unknown" };
  }
  // An incomplete scan cannot show a title is unique, so a title lookup is refused rather than guessed.
  if (!complete) return { kind: "unknown" };
  const key = journeyTitleKey(ref);
  const matches = journeys.filter((j) => isActiveJourney(j) && journeyTitleKey(j.title) === key);
  if (matches.length === 1) return { kind: "ok", journey: matches[0]! };
  return matches.length === 0 ? { kind: "not-found" } : { kind: "ambiguous", matches };
}

export interface JourneyProjection {
  /** Counted, active leaves, each once. */
  readonly leaves: readonly Ticket[];
  readonly excluded: readonly { readonly ref: string; readonly reason: "archived" | "deleted" | "duplicate-id" }[];
  readonly unresolved: readonly { readonly ref: string; readonly reason: "missing" | "ambiguous" | "cycle" }[];
  /** Unreadable ticket files that could sit under a referenced umbrella. */
  readonly uncertainFiles: readonly string[];
  /** Leaves reached more than once (direct and through an umbrella, or two umbrellas). */
  readonly overlaps: number;
  /** False when anything is unresolved. */
  readonly complete: boolean;
}

/**
 * The diagnostic traversal. A recursion stack finds cycles; a separate visited
 * set dedupes leaves, so overlapping direct and umbrella membership is never
 * mistaken for a cycle. Archived and deleted umbrellas are walked through,
 * contributing nothing themselves, as countedActiveUmbrellaLeaves does.
 */
export function projectJourney(state: ProjectState, journey: Journey): JourneyProjection {
  const duplicates = state.ticketIdentity.duplicateIds;
  const normalize = ticketRefNormalizer(state.tickets);
  const byId = new Map<string, Ticket>();
  for (const t of state.tickets) if (!duplicates.has(t.id)) byId.set(t.id, t);
  const childrenOf = new Map<string, Ticket[]>();
  for (const t of byId.values()) {
    if (typeof t.parentTicket !== "string") continue;
    const p = normalize(t.parentTicket);
    childrenOf.set(p, [...(childrenOf.get(p) ?? []), t]);
  }
  const leaves: Ticket[] = [];
  const excluded: { ref: string; reason: "archived" | "deleted" | "duplicate-id" }[] = [];
  const unresolved: { ref: string; reason: "missing" | "ambiguous" | "cycle" }[] = [];
  const seenLeaf = new Set<string>();
  const seenNode = new Set<string>();
  let overlaps = 0;

  const traversed = new Set<string>();
  const walk = (ref: string, stack: Set<string>): void => {
    traversed.add(ref);
    if (duplicates.has(ref)) { excluded.push({ ref, reason: "duplicate-id" }); return; }
    const t = byId.get(ref);
    if (!t) {
      // A non-canonical stored child (a display id written by hand) that resolves uniquely is walked; validate names it.
      const n = normalize(ref);
      if (n !== ref && byId.has(n)) { walk(n, stack); return; }
      const claims = state.tickets.filter((x) => {
        const r = x as Record<string, unknown>;
        return r.displayId === ref || (Array.isArray(r.previousDisplayIds) && r.previousDisplayIds.includes(ref));
      }).length;
      unresolved.push({ ref, reason: claims > 1 ? "ambiguous" : "missing" });
      return;
    }
    traversed.add(t.id);
    if (stack.has(t.id)) { unresolved.push({ ref: t.id, reason: "cycle" }); return; }
    const kids = childrenOf.get(t.id) ?? [];
    if (kids.length > 0 && state.umbrellaIDs.has(t.id)) {
      if (seenNode.has(t.id)) { overlaps++; return; }
      seenNode.add(t.id);
      stack.add(t.id);
      for (const k of kids) walk(k.id, stack);
      stack.delete(t.id);
      return;
    }
    if (!isActiveLifecycle(t)) { excluded.push({ ref: t.id, reason: t.lifecycle === "deleted" ? "deleted" : "archived" }); return; }
    if (seenLeaf.has(t.id)) { overlaps++; return; }
    seenLeaf.add(t.id);
    leaves.push(t);
  };
  for (const c of journey.children) walk(c, new Set<string>());

  // The loader's ancestry analysis: an omitted record that could be, or sit under, ANY ticket this
  // journey reached (apparent leaves included, since a leaf whose only child was omitted looks like one).
  const reach = state.omittedReach();
  const uncertainFiles = state.omittedTickets
    .filter((_, i) => { const r = reach[i]!; return r.every || r.ids.some((id) => traversed.has(id)); })
    .map((o) => o.file);
  return { leaves, excluded, unresolved, uncertainFiles, overlaps, complete: unresolved.length === 0 };
}

export type JourneyStateName =
  | "No tickets"
  | "Incomplete"
  | "Uncertain"
  | "No current tickets"
  | "Withdrawn"
  | "Delivered with gaps"
  | "Delivered, not proven"
  | "In progress"
  | "Not started";

export interface JourneyState {
  readonly state: JourneyStateName;
  readonly detail: string;
  readonly counts: { readonly delivered: number; readonly withdrawn: number; readonly inProgress: number; readonly notStarted: number; readonly waitingOnOwner: number };
}

/** From the existing classifiers only (derivesComplete, isEffectivelyWithdrawn); first match wins. */
export function deriveJourneyState(journey: Journey, p: JourneyProjection): JourneyState {
  const terminal = p.leaves.filter(derivesComplete);
  const withdrawn = terminal.filter((t) => isEffectivelyWithdrawn(t)).length;
  const delivered = terminal.length - withdrawn;
  const open = p.leaves.filter((t) => !derivesComplete(t));
  const inProgress = open.filter((t) => t.status === "inprogress").length;
  const waitingOnOwner = open.filter((t) => hasOwnerCheckpoint(t)).length;
  const counts = { delivered, withdrawn, inProgress, notStarted: open.length - inProgress, waitingOnOwner };
  const owner = waitingOnOwner > 0 ? `; waiting on the owner: ${waitingOnOwner}` : "";
  const reasons = (rs: readonly { reason: string }[]) => {
    const by = new Map<string, number>();
    for (const r of rs) by.set(r.reason, (by.get(r.reason) ?? 0) + 1);
    return [...by].map(([k, n]) => `${n} ${k}`).join(", ");
  };
  if (journey.children.length === 0) return { state: "No tickets", detail: "no tickets linked", counts };
  if (!p.complete) return { state: "Incomplete", detail: `${p.unresolved.length} reference(s) unresolved (${reasons(p.unresolved)})`, counts };
  if (p.leaves.length === 0) return { state: "No current tickets", detail: p.excluded.length > 0 ? `left out: ${reasons(p.excluded)}` : "no current leaves", counts };
  if (open.length === 0 && p.uncertainFiles.length > 0) {
    return { state: "Uncertain", detail: `${p.uncertainFiles.length} unreadable ticket file(s) could belong here; no completion is claimed`, counts };
  }
  if (open.length === 0 && withdrawn === terminal.length) return { state: "Withdrawn", detail: `all ${withdrawn} parts were withdrawn`, counts };
  if (open.length === 0 && withdrawn > 0) return { state: "Delivered with gaps", detail: `${delivered} delivered, ${withdrawn} withdrawn`, counts };
  if (open.length === 0) return { state: "Delivered, not proven", detail: `${delivered} delivered; proof is not derived in this release`, counts };
  if (inProgress > 0 || terminal.length > 0) {
    return { state: "In progress", detail: `${delivered} delivered, ${withdrawn} withdrawn, ${inProgress} in progress, ${counts.notStarted} not started${owner}`, counts };
  }
  return { state: "Not started", detail: `${counts.notStarted} not started${owner}`, counts };
}

export interface JourneyFinding {
  readonly level: "warning";
  readonly code: string;
  readonly message: string;
  readonly entity: string | null;
}

/** validate's journey warnings. Never errors: a journey never fails validate in this slice. */
export function journeyFindings(root: string, state: ProjectState): JourneyFinding[] {
  const load = loadJourneys(root);
  const out: JourneyFinding[] = load.warnings.map((w) => ({ level: "warning", code: "journey_unreadable", message: `${mdFieldMax(w.file, 200)}: ${mdFieldMax(w.message, 400)}`, entity: null }));
  if (load.incomplete !== null) out.push({ level: "warning", code: "journey_scan_incomplete", message: `the journey scan stopped early (${load.incomplete} limit); journey findings are incomplete`, entity: null });
  const titles = new Map<string, number>();
  for (const j of load.journeys) if (isActiveJourney(j)) titles.set(journeyTitleKey(j.title), (titles.get(journeyTitleKey(j.title)) ?? 0) + 1);
  const ids = new Set(state.tickets.map((t) => t.id));
  for (const j of load.journeys) {
    if (isActiveJourney(j) && (titles.get(journeyTitleKey(j.title)) ?? 0) > 1) out.push({ level: "warning", code: "journey_ambiguous_title", message: `the title is shared by another active journey; refer to it by hash`, entity: j.id });
    const seen = new Set<string>();
    for (const c of j.children) {
      if (seen.has(c)) out.push({ level: "warning", code: "journey_duplicate_child", message: `${mdFieldMax(c, 200)} is listed twice`, entity: j.id });
      seen.add(c);
      if (!ids.has(c) && ticketRefNormalizer(state.tickets)(c) !== c) out.push({ level: "warning", code: "journey_noncanonical_child", message: `${mdFieldMax(c, 200)} is not a stable ticket id; it resolves to ${mdFieldMax(ticketRefNormalizer(state.tickets)(c), 200)}`, entity: j.id });
    }
    const p = projectJourney(state, j);
    for (const u of p.unresolved) out.push({ level: "warning", code: "journey_unresolved_child", message: `${mdFieldMax(u.ref, 200)} is unresolved (${u.reason})`, entity: j.id });
    if (p.uncertainFiles.length > 0) out.push({ level: "warning", code: "journey_uncertain", message: `${p.uncertainFiles.length} unreadable ticket file(s) could belong to this journey`, entity: j.id });
  }
  return out;
}
