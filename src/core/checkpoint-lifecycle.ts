/**
 * T-537: the owner checkpoint lifecycle -- create, attach, resolve, change,
 * reopen, retire. These are the only writers of a checkpoint's record, its
 * status, completion date and ticket lifecycle: each holds LIFECYCLE_AUTHORITY
 * for the one write it makes (core/checkpoint-guard.ts), under the project
 * lock, after comparing the caller's expected `{generation, revision, digest}`
 * with the record on disk. A stale expectation is refused, so two owners
 * answering the same question cannot both win.
 *
 * The generation advances on every mutation (resolve, change, reopen,
 * retire; create and attach start it at 1), so evidence taken before any of
 * them no longer matches. The revision advances only when the reviewed
 * content changes.
 *
 * Retirement is the only release that is not an approval; nothing deletes a
 * checkpoint. The CLI and MCP surfaces are thin wrappers over these.
 */
import { exemptCompletion } from "./completion-check.js";
import { CONFLICT_SETTLEMENT_AUTHORITY, LIFECYCLE_AUTHORITY, sameValue } from "./checkpoint-guard.js";
import { createHash } from "node:crypto";
import { extname, join } from "node:path";
import { CHECKPOINT_SCHEMA_VERSION, IMMUTABLE_EVIDENCE_SCHEMA_VERSION } from "./errors.js";
import { recordPrimaryTarget, recordRequiredCommitTarget } from "./board-write-recorder.js";
import { publishEvidenceRevision, readEvidenceSource, verifyStoredRevision, type EvidenceIoHooks } from "./checkpoint-evidence-files.js";
import {
  CHECKPOINT_GUIDANCE_MAX_BYTES,
  MAX_CHECKPOINT_COUNTER,
  OwnerCheckpointSchema,
  checkpointApproved,
  checkpointDigest,
  hasOwnerCheckpoint,
  isWellFormedText,
  parseEvidenceMode,
  parseOwnerCheckpoint,
  EVIDENCE_MODE_FIELD,
  GUIDANCE_STAMP_MISMATCH,
  GUIDANCE_STRIPPED,
  evidenceModeValue,
  guidanceStampMismatch,
  guidanceStripped,
  hasCheckpointGuidance,
  type CheckpointHistoryEntry,
  type CheckpointKind,
  type CheckpointResolution,
  type OwnerCheckpoint,
} from "./owner-checkpoint.js";
import {
  prepareTicketWrite,
  resolveActor,
  runTransactionUnlocked,
  ticketFilePath,
  TransactionCommittedUnconfirmedError,
  TransactionRecoveryPendingError,
  withProjectLock,
  writeTicketUnlocked,
} from "./project-loader.js";
import type { ProjectState } from "./project-state.js";
import { resolveAndNormalizeTicketRef } from "./ref-normalization.js";
import { displayIdOf } from "./resolver.js";
import { CliValidationError, todayISO } from "../cli/helpers.js";
import { prepareNewTicketUnlocked, validatePostWriteState } from "../cli/commands/ticket.js";
import { prepareRulingUnlocked, rulingCreatePreflight, type RulingCreateInput } from "../cli/commands/ruling.js";
import type { Ticket } from "../models/ticket.js";

export interface CheckpointContentInput {
  readonly kind: CheckpointKind;
  readonly question?: string;
  readonly criteria?: string;
  readonly evidenceRefs: readonly string[];
  /**
   * ISS-1436 guidance. On create and attach, a string sets the field and
   * anything else leaves it absent. On change, an omitted field keeps its
   * value, null clears it and a string replaces it.
   */
  readonly recommendation?: string | null;
  readonly defaultOnSilence?: string | null;
  readonly dueAt?: string | null;
}

/** ISS-1436: the guidance a checkpoint carries after a create, attach or change. */
interface CheckpointGuidance {
  readonly recommendation?: string;
  readonly defaultOnSilence?: string;
  readonly dueAt?: string;
}

const GIVEN_DUE_AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-](\d{2}):(\d{2}))$/;

/**
 * ISS-1436: a due date names its offset (`Z` or `+hh:mm`), so "due" never
 * depends on the reader's time zone; it is stored as a UTC instant and must
 * still be ahead of the tool clock. A date-only or offset-less value is refused.
 */
export function normalizeDueAt(value: string, now: Date): string {
  const m = GIVEN_DUE_AT.exec(value);
  const bad = (why: string): never => {
    throw new CliValidationError("invalid_input", `dueAt "${value}" ${why}; give an ISO 8601 date-time with an explicit offset, such as 2026-12-31T17:00:00Z or 2026-12-31T09:00:00-08:00`);
  };
  if (!m) return bad("is not a date-time with an explicit offset");
  const [year, month, day, hour, minute, second] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? "0"].map(Number);
  const daysInMonth = new Date(Date.UTC(year!, month!, 0)).getUTCDate();
  const offsetOk = m[7] === "Z" || (Number(m[8]) <= 23 && Number(m[9]) <= 59);
  if (month! < 1 || month! > 12 || day! < 1 || day! > daysInMonth || hour! > 23 || minute! > 59 || second! > 59 || !offsetOk) {
    return bad("is not a valid date-time");
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return bad("is not a valid date-time");
  const stored = new Date(ms).toISOString();
  if (ms <= now.getTime()) {
    throw new CliValidationError("invalid_input", `dueAt ${stored} is already past (tool clock ${now.toISOString()}); a due date must be ahead.`);
  }
  return stored;
}

function guidanceText(name: string, text: string): string {
  if (text.length === 0 || Buffer.byteLength(text, "utf8") > CHECKPOINT_GUIDANCE_MAX_BYTES) {
    throw new CliValidationError("invalid_input", `Checkpoint ${name} must hold 1 to ${CHECKPOINT_GUIDANCE_MAX_BYTES} bytes.`);
  }
  return text;
}

/** The guidance after this write: `prior` is what a change starts from (undefined on create and attach). */
function guidanceOf(input: CheckpointContentInput, prior: CheckpointGuidance | undefined, now: Date): CheckpointGuidance {
  const pick = <K extends keyof CheckpointGuidance>(key: K, parse: (v: string) => string): CheckpointGuidance[K] => {
    const given = input[key];
    if (given === undefined) return prior?.[key];
    if (given === null) return undefined;
    return parse(given);
  };
  const recommendation = pick("recommendation", (v) => guidanceText("recommendation", v));
  const defaultOnSilence = pick("defaultOnSilence", (v) => guidanceText("defaultOnSilence", v));
  const dueAt = pick("dueAt", (v) => normalizeDueAt(v, now));
  return {
    ...(recommendation !== undefined && { recommendation }),
    ...(defaultOnSilence !== undefined && { defaultOnSilence }),
    ...(dueAt !== undefined && { dueAt }),
  };
}

/** What the caller last saw; every handler but create and attach compares it under the lock. */
export interface ExpectedCheckpoint {
  readonly generation: number;
  readonly revision: number;
  readonly digest: string;
}

/**
 * The next revision or generation. Refused past MAX_SAFE_INTEGER: beyond it an
 * increment no longer changes the number, so a stale approval would match.
 */
export function nextCounter(value: number, name: "revision" | "generation"): number {
  if (!Number.isSafeInteger(value) || value >= MAX_CHECKPOINT_COUNTER) {
    throw new CliValidationError("conflict", `Cannot advance the checkpoint ${name} past ${MAX_CHECKPOINT_COUNTER}; it would stop being exact.`);
  }
  return value + 1;
}

/**
 * Reviewed text must be well formed. The pen's T-537 ruling: a lone UTF-16
 * surrogate and U+FFFD are both refused, because the Mac app reads a lone
 * surrogate as U+FFFD and the two languages must hash the same text.
 */
function assertWellFormed(content: CheckpointContentInput): void {
  const fields: [string, string | undefined][] = [
    ["question", content.question],
    ["criteria", content.criteria],
    ["recommendation", content.recommendation ?? undefined],
    ["defaultOnSilence", content.defaultOnSilence ?? undefined],
    ...content.evidenceRefs.map((r, i): [string, string] => [`evidenceRefs[${i}]`, r]),
  ];
  for (const [name, text] of fields) {
    if (text !== undefined && !isWellFormedText(text)) {
      throw new CliValidationError(
        "invalid_input",
        `Checkpoint ${name} holds a lone UTF-16 surrogate or U+FFFD (the replacement character). ` +
          "The Mac app cannot hash either the same way as the CLI; replace it with the character you meant.",
      );
    }
  }
}

type CheckpointContentFields = Pick<OwnerCheckpoint, "kind" | "question" | "criteria" | "recommendation" | "defaultOnSilence" | "dueAt" | "evidenceRefs">;

function contentOf(input: CheckpointContentInput, guidance: CheckpointGuidance): CheckpointContentFields {
  return {
    kind: input.kind,
    ...(input.question !== undefined && { question: input.question }),
    ...(input.criteria !== undefined && { criteria: input.criteria }),
    ...guidance,
    evidenceRefs: [...input.evidenceRefs],
  };
}

/** Validates a record about to be written; the schema's own refinements name what is missing. */
function validated(record: unknown): OwnerCheckpoint {
  const parsed = OwnerCheckpointSchema.safeParse(record);
  if (!parsed.success) {
    throw new CliValidationError("invalid_input", `Invalid checkpoint: ${parsed.error.issues.map((i) => `${i.path.join(".") || "checkpoint"}: ${i.message}`).join("; ")}`);
  }
  return parsed.data;
}

/**
 * A history entry for an event, taken from the record AFTER the event: its
 * generation, revision, digest and reviewed content. `resolution` is the one
 * in force after the event, except for `changed` and `reopened`, which carry
 * the resolution they displaced (`displaced`), so no answer is ever lost.
 */
function historyEntry(
  cp: OwnerCheckpoint,
  event: CheckpointHistoryEntry["event"],
  by: string,
  at: string,
  extra?: { reason?: string; displaced?: CheckpointResolution },
): CheckpointHistoryEntry {
  const resolution = extra && "displaced" in extra ? extra.displaced : cp.resolution;
  return {
    event,
    at,
    by,
    generation: cp.generation,
    revision: cp.revision,
    digest: cp.digest,
    kind: cp.kind,
    ...(cp.question !== undefined && { question: cp.question }),
    ...(cp.criteria !== undefined && { criteria: cp.criteria }),
    ...(cp.recommendation !== undefined && { recommendation: cp.recommendation }),
    ...(cp.defaultOnSilence !== undefined && { defaultOnSilence: cp.defaultOnSilence }),
    ...(cp.dueAt !== undefined && { dueAt: cp.dueAt }),
    evidenceRefs: [...cp.evidenceRefs],
    ...(resolution !== undefined && { resolution }),
    ...(extra?.reason !== undefined && { reason: extra.reason }),
  };
}

function without(cp: OwnerCheckpoint, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = { ...cp };
  for (const k of keys) delete out[k];
  return out;
}

function freshRecord(owner: string, input: CheckpointContentInput, by: string, at: string): OwnerCheckpoint {
  assertWellFormed(input);
  const content = contentOf(input, guidanceOf(input, undefined, new Date()));
  const base = { ...content, owner, lifecycle: "active" as const, revision: 1, generation: 1, digest: checkpointDigest(content), history: [] as CheckpointHistoryEntry[] };
  const record = validated(base);
  return validated({ ...record, history: [historyEntry(record, "created", by, at)] });
}

function findTicket(state: ProjectState, id: string): Ticket {
  let resolved: string;
  try {
    resolved = resolveAndNormalizeTicketRef(state, id);
  } catch {
    throw new CliValidationError("not_found", `Ticket ${id} not found`);
  }
  const t = state.ticketByID(resolved);
  if (!t) throw new CliValidationError("not_found", `Ticket ${id} not found`);
  return t;
}

/** The checkpoint on `ticket`, refused when absent, unrecognized, or not what the caller expected. */
function currentCheckpoint(ticket: Ticket, expected: ExpectedCheckpoint): OwnerCheckpoint {
  const label = displayIdOf(ticket);
  const p = parseOwnerCheckpoint(ticket);
  if (p.kind === "absent") throw new CliValidationError("invalid_input", `${label} is not an owner checkpoint`);
  if (p.kind === "unrecognized") {
    throw new CliValidationError("conflict", `${label} carries a checkpoint this CLI cannot read (${p.reason}); it blocks its dependents until the file is fixed by hand.`);
  }
  const cp = p.checkpoint;
  if (cp.generation !== expected.generation || cp.revision !== expected.revision || cp.digest !== expected.digest) {
    throw new CliValidationError(
      "conflict",
      `${label} changed since you read it: now generation ${cp.generation}, revision ${cp.revision}, digest ${cp.digest}. Read it again and decide against what it says now.`,
    );
  }
  return cp;
}

/**
 * Checkpoints exist only in a project `checkpoint enable` stamped at schema
 * version 4, which every client that ignores them refuses to write. Checked
 * under the lock before any ID is allocated or any file written; the config
 * is never upgraded here.
 */
function assertCheckpointsEnabled(state: ProjectState): void {
  const version = state.config.schemaVersion;
  if (version === undefined || version < CHECKPOINT_SCHEMA_VERSION) {
    throw new CliValidationError(
      "conflict",
      `Owner checkpoints are not enabled in this project (config schemaVersion ${version ?? "unset"}, needs ${CHECKPOINT_SCHEMA_VERSION}). ` +
        "Run `storybloq checkpoint enable` first; nothing enables them implicitly.",
    );
  }
}

/** T-538: the only evidence mode a create or attach may request. */
export type CheckpointEvidenceMode = "immutable";

/** Immutable evidence needs a project stamped at schema 5; checked under the lock, never upgraded here. */
/**
 * ISS-1436: the checkpointEvidenceMode a record carries, written in the same
 * write as the record: the base mode, guided when any guidance is present.
 * `undefined` removes the field.
 */
function stampFields(base: "legacy" | "immutable", record: OwnerCheckpoint): Partial<Ticket> {
  return { [EVIDENCE_MODE_FIELD]: evidenceModeValue(base, hasCheckpointGuidance(record)) } as Partial<Ticket>;
}

function evidenceModeFields(state: ProjectState, mode: CheckpointEvidenceMode | undefined): Partial<Ticket> {
  if (mode === undefined) return {};
  if (mode !== "immutable") throw new CliValidationError("invalid_input", `Unknown checkpoint evidence mode "${String(mode)}": the only mode is immutable`);
  const version = state.config.schemaVersion;
  if (version === undefined || version < IMMUTABLE_EVIDENCE_SCHEMA_VERSION) {
    throw new CliValidationError(
      "conflict",
      `Immutable checkpoint evidence is not enabled in this project (config schemaVersion ${version ?? "unset"}, needs ${IMMUTABLE_EVIDENCE_SCHEMA_VERSION}). ` +
        "Run `storybloq checkpoint enable --immutable-evidence` first; nothing enables it implicitly.",
    );
  }
  return { checkpointEvidenceMode: "immutable" } as Partial<Ticket>;
}

/**
 * A mode this CLI does not know is never read as legacy: a write under the
 * weaker rules could approve what the newer rules would refuse.
 */
function assertEvidenceModeSupported(ticket: Ticket, verb: string): "legacy" | "immutable" {
  const mode = parseEvidenceMode(ticket);
  if (mode.kind === "unsupported") {
    throw new CliValidationError(
      "conflict",
      `Cannot ${verb} ${displayIdOf(ticket)}: its checkpoint evidence mode (${JSON.stringify(mode.value)}) is one this CLI does not know. ` +
        "Update storybloq, or fix the file by hand.",
    );
  }
  return mode.kind;
}

/** On an immutable checkpoint every evidence ref is one of its stored revisions. */
async function assertStoredRevisions(root: string, ticket: Ticket, refs: readonly string[]): Promise<void> {
  for (const ref of refs) await verifyStoredRevision(root, ticket.id, ref, displayIdOf(ticket));
}

function assertActive(ticket: Ticket, cp: OwnerCheckpoint, verb: string): void {
  if (cp.lifecycle !== "active") throw new CliValidationError("conflict", `Cannot ${verb} ${displayIdOf(ticket)}: the checkpoint is retired`);
}

async function writeCheckpoint(ticket: Ticket, record: OwnerCheckpoint, fields: Partial<Ticket>, state: ProjectState, root: string, createOnly = false): Promise<Ticket> {
  const next = { ...ticket, ...fields, ownerCheckpoint: record } as Ticket;
  validatePostWriteState(next, state, createOnly);
  await writeTicketUnlocked(next, root, { createOnly, authority: LIFECYCLE_AUTHORITY });
  return next;
}

// --- create / attach -------------------------------------------------------------------

export async function createCheckpoint(
  root: string,
  args: {
    title: string;
    description: string;
    phase: string | null;
    type?: string;
    blockedBy?: string[];
    parentTicket?: string | null;
    owner: string;
    content: CheckpointContentInput;
    actor?: string;
    evidenceMode?: CheckpointEvidenceMode;
  },
): Promise<Ticket> {
  const by = await resolveActor(root, args.actor);
  let created: Ticket | undefined;
  await withProjectLock(root, { strict: true }, async ({ state }) => {
    const next = await buildCheckpointTicketUnlocked(state, root, args, by);
    validatePostWriteState(next, state, true);
    await writeTicketUnlocked(next, root, { createOnly: true, authority: LIFECYCLE_AUTHORITY });
    created = next;
  });
  if (!created) throw new Error("Checkpoint not created");
  return created;
}

/**
 * T-538 S2: the new checkpoint ticket `createCheckpoint` writes, built under
 * a lock the caller already holds: checkpoints enabled, the evidence mode
 * allowed, a fresh id, immutable refs verified as stored revisions. Nothing
 * is written; the caller validates and commits it with LIFECYCLE_AUTHORITY.
 */
export async function buildCheckpointTicketUnlocked(
  state: ProjectState,
  root: string,
  args: {
    title: string;
    description: string;
    phase: string | null;
    type?: string;
    blockedBy?: string[];
    parentTicket?: string | null;
    owner: string;
    content: CheckpointContentInput;
    evidenceMode?: CheckpointEvidenceMode;
  },
  by: string,
): Promise<Ticket> {
  assertCheckpointsEnabled(state);
  const modeFields = evidenceModeFields(state, args.evidenceMode);
  const ticket = await prepareNewTicketUnlocked({
    title: args.title,
    type: args.type ?? "task",
    phase: args.phase,
    description: args.description,
    blockedBy: args.blockedBy ?? [],
    parentTicket: args.parentTicket ?? null,
  }, state, root);
  if (args.evidenceMode === "immutable") await assertStoredRevisions(root, ticket, args.content.evidenceRefs ?? []);
  const record = freshRecord(args.owner, args.content, by, new Date().toISOString());
  return { ...ticket, ...modeFields, ...stampFields(args.evidenceMode ?? "legacy", record), ownerCheckpoint: record } as Ticket;
}

/**
 * T-538 S2: the create write of a checkpoint ticket built by
 * `buildCheckpointTicketUnlocked`, as a transaction operation under the held
 * lock, carrying this module's write authority.
 */
export async function prepareCheckpointCreateWrite(ticket: Ticket, root: string): Promise<{ target: string; content: string }> {
  return prepareTicketWrite(ticket, root, { authority: LIFECYCLE_AUTHORITY });
}

/** Makes an existing open, unclaimed, un-earmarked ticket a checkpoint. */
export async function attachCheckpoint(
  root: string,
  id: string,
  args: { owner: string; content: CheckpointContentInput; actor?: string; evidenceMode?: CheckpointEvidenceMode },
): Promise<Ticket> {
  const by = await resolveActor(root, args.actor);
  let updated: Ticket | undefined;
  await withProjectLock(root, { strict: true }, async ({ state }) => {
    assertCheckpointsEnabled(state);
    const modeFields = evidenceModeFields(state, args.evidenceMode);
    const ticket = findTicket(state, id);
    const label = displayIdOf(ticket);
    if (hasOwnerCheckpoint(ticket)) throw new CliValidationError("conflict", `${label} is already an owner checkpoint`);
    if (ticket.status !== "open") throw new CliValidationError("conflict", `Cannot attach a checkpoint to ${label}: it is ${ticket.status}, not open`);
    if (ticket.lifecycle !== undefined && ticket.lifecycle !== "active") throw new CliValidationError("conflict", `Cannot attach a checkpoint to ${label}: it is ${ticket.lifecycle}`);
    const raw = ticket as Record<string, unknown>;
    if (raw.claim != null || raw.claimedBySession != null || raw.earmark != null) {
      throw new CliValidationError("conflict", `Cannot attach a checkpoint to ${label}: it is claimed or earmarked; release it first`);
    }
    if ((ticket as Record<string, unknown>).checkpointEvidenceMode !== undefined) {
      throw new CliValidationError("conflict", `Cannot attach a checkpoint to ${label}: it already carries checkpointEvidenceMode; fix the file by hand first`);
    }
    if (args.evidenceMode === "immutable") await assertStoredRevisions(root, ticket, args.content.evidenceRefs ?? []);
    const record = freshRecord(args.owner, args.content, by, new Date().toISOString());
    updated = await writeCheckpoint(ticket, record, { ...modeFields, ...stampFields(args.evidenceMode ?? "legacy", record) }, state, root);
  });
  if (!updated) throw new Error("Checkpoint not attached");
  return updated;
}

// --- resolve --------------------------------------------------------------------------

export interface ResolveArgs {
  /** The owner's answer. Exactly one of `response` and `byDefault` is given (ISS-1436). */
  readonly response?: string;
  /**
   * ISS-1436: apply the checkpoint's defaultOnSilence as the answer. An
   * explicit pen action, allowed only once the tool clock reaches dueAt; it
   * takes no response and records no ruling.
   */
  readonly byDefault?: boolean;
  readonly artifactRef?: string;
  readonly actor?: string;
  /** Also record the answer as an accepted ruling, committed with the checkpoint in one transaction. */
  readonly ruling?: RulingCreateInput & { readonly clientTaskId?: string };
}

/**
 * T-567: a decision checkpoint's question is the ruling's context when the
 * caller gives none. An explicit context wins, even an invalid one: the
 * answer-shape gate then judges it, never the question behind it.
 */
function rulingWithQuestion<R extends RulingCreateInput>(ruling: R, cp: OwnerCheckpoint): R {
  if (ruling.context !== undefined || cp.kind !== "decision" || cp.question === undefined) return ruling;
  return { ...ruling, context: cp.question };
}

/**
 * ISS-1436: every check a resolution makes, and the resolved ticket it would
 * write, under the caller's held lock; nothing is written. `checkpoint
 * resolve` and a ruling that answers a checkpoint both go through it.
 */
export async function prepareCheckpointResolutionUnlocked(
  state: ProjectState,
  root: string,
  id: string,
  expected: ExpectedCheckpoint,
  args: { readonly response?: string; readonly byDefault?: boolean; readonly artifactRef?: string },
  by: string,
  rulingId?: string,
  answering = false,
): Promise<{ ticket: Ticket; next: Ticket; label: string }> {
  const byDefault = args.byDefault === true;
  assertCheckpointsEnabled(state);
  const ticket = findTicket(state, id);
  const cp = currentCheckpoint(ticket, expected);
  const label = displayIdOf(ticket);
  // ISS-1436: a ruling that answers a checkpoint names its refusal not_pending when the checkpoint is already answered or retired.
  if (answering && (cp.lifecycle !== "active" || checkpointApproved(ticket))) {
    throw new CliValidationError("conflict", `not_pending: ${label} is ${cp.lifecycle !== "active" ? "retired" : "already answered at this revision"}; a ruling can answer only a pending checkpoint`);
  }
  assertActive(ticket, cp, "resolve");
  const mode = assertEvidenceModeSupported(ticket, "resolve");
  if (checkpointApproved(ticket)) throw new CliValidationError("conflict", `${label} is already approved at this revision; reopen or change it first`);
  if (guidanceStripped(cp)) throw new CliValidationError("conflict", `${label}: ${GUIDANCE_STRIPPED}, then resolve.`);
  if (checkpointDigest(cp) !== cp.digest) {
    throw new CliValidationError("conflict", `${label}: the stored digest does not match the checkpoint's content, so what would be approved is ambiguous. Change it to restate the content, then resolve.`);
  }
  if (guidanceStampMismatch(ticket)) throw new CliValidationError("conflict", `${label}: ${GUIDANCE_STAMP_MISMATCH}, then resolve.`);
  // ISS-1436: the default applies only when the checkpoint names one and a due date, and the tool clock has reached it.
  const now = new Date();
  if (byDefault) {
    if (cp.defaultOnSilence === undefined) throw new CliValidationError("invalid_input", `no_default: ${label} has no defaultOnSilence to apply; set one with checkpoint change, or answer it.`);
    if (cp.dueAt === undefined) throw new CliValidationError("invalid_input", `no_due_date: ${label} has no dueAt, so its default never applies; set one with checkpoint change, or answer it.`);
    if (now.getTime() < Date.parse(cp.dueAt)) {
      throw new CliValidationError("invalid_input", `not_due: ${label} is due at ${cp.dueAt}; its default cannot be applied before then (tool clock ${now.toISOString()}).`);
    }
  }
  if (cp.kind === "acceptance" && (args.artifactRef === undefined || args.artifactRef.length === 0)) {
    throw new CliValidationError("invalid_input", `${label} is an acceptance checkpoint: name the reviewed artifact (artifactRef)`);
  }
  // T-538: on immutable evidence, the reviewed artifact is one of the
  // content-addressed revisions the record names, never free text.
  if (mode === "immutable" && args.artifactRef !== undefined && args.artifactRef.length > 0) {
    if (!cp.evidenceRefs.includes(args.artifactRef)) {
      throw new CliValidationError(
        "invalid_input",
        `${label} uses immutable evidence: artifactRef must be one of its evidence revisions (${cp.evidenceRefs.length > 0 ? cp.evidenceRefs.join(", ") : "none yet; add one with checkpoint evidence"}).`,
      );
    }
    // The owner approves bytes, so the file must still be the bytes its name records.
    await verifyStoredRevision(root, ticket.id, args.artifactRef, label);
  }

  const generation = nextCounter(cp.generation, "generation");
  const at = now.toISOString();
  const resolution: CheckpointResolution = {
    response: byDefault ? cp.defaultOnSilence! : args.response!,
    ...(byDefault && { appliedByDefault: true as const }),
    respondedBy: by,
    respondedAt: at,
    ...(args.artifactRef !== undefined && args.artifactRef.length > 0 && { artifactRef: args.artifactRef }),
    ...(rulingId !== undefined && { rulingId }),
    revision: cp.revision,
    digest: cp.digest,
    generation,
  };
  const resolved = { ...cp, generation, resolution };
  const record = validated({ ...resolved, history: [...cp.history, historyEntry(resolved, "resolved", by, at)] });
  exemptCompletion("checkpoint-resolve");
  const fields: Partial<Ticket> = { status: "complete", completedDate: todayISO() };
  const next = { ...ticket, ...fields, ownerCheckpoint: record } as Ticket;
  validatePostWriteState(next, state, false);
  return { ticket, next, label };
}

/**
 * ISS-1436 + T-567: a ruling that answers exactly one decision checkpoint
 * takes that checkpoint's question as its context when it gives none, as
 * `checkpoint resolve --ruling` does. The triple is checked here, before the
 * ruling is built; the resolution's own checks run again before any write.
 */
export function rulingInputForAnswers<R extends RulingCreateInput>(state: ProjectState, ruling: R, answers: readonly CheckpointAnswer[]): R {
  if (answers.length !== 1) return ruling;
  const a = answers[0]!;
  assertCheckpointsEnabled(state);
  const cp = currentCheckpoint(findTicket(state, a.id), { generation: a.generation, revision: a.revision, digest: a.digest });
  return rulingWithQuestion(ruling, cp);
}

/** ISS-1436: a checkpoint a ruling answers, at the state the ruling was written against. */
export interface CheckpointAnswer {
  readonly id: string;
  readonly generation: number;
  readonly revision: number;
  readonly digest: string;
  readonly artifactRef?: string;
}

/**
 * ISS-1436: the ticket writes that resolve each checkpoint a ruling answers,
 * prepared under the caller's held lock and refused as a whole before
 * anything is written. The ruling's text is the response and its id the
 * rulingId. Two answers naming one checkpoint are refused, whatever their
 * triples. `citesFor` folds a citation of the same ruling into the same
 * ticket write, so each file is written once.
 */
export async function prepareRulingAnswersUnlocked(
  state: ProjectState,
  root: string,
  answers: readonly CheckpointAnswer[],
  text: string,
  rulingId: string,
  by: string,
  citesFor: (ticketId: string) => readonly string[] | undefined,
): Promise<{ readonly ticketIds: ReadonlySet<string>; readonly ops: { op: "write"; target: string; content: string }[] }> {
  assertCheckpointsEnabled(state);
  const ticketIds = new Set<string>();
  for (const a of answers) {
    const t = findTicket(state, a.id);
    if (ticketIds.has(t.id)) {
      throw new CliValidationError("invalid_input", `answers_duplicate: ${displayIdOf(t)} is answered twice by one ruling; name each checkpoint once`);
    }
    ticketIds.add(t.id);
  }
  const ops: { op: "write"; target: string; content: string }[] = [];
  for (const a of answers) {
    const expected = { generation: a.generation, revision: a.revision, digest: a.digest };
    const { next } = await prepareCheckpointResolutionUnlocked(
      state, root, a.id, expected, { response: text, ...(a.artifactRef !== undefined ? { artifactRef: a.artifactRef } : {}) }, by, rulingId, true,
    );
    const cites = citesFor(next.id);
    const written = cites !== undefined ? ({ ...next, citesRulings: [...cites] } as Ticket) : next;
    const op = await prepareTicketWrite(written, root, { authority: LIFECYCLE_AUTHORITY });
    ops.push({ op: "write", ...op });
  }
  return { ticketIds, ops };
}

/**
 * Approves the checkpoint at its current revision. A decision needs a
 * response; an acceptance also needs the reviewed artifact. The ticket
 * completes, and a `resolved` event records the content and the answer.
 */
export async function resolveCheckpoint(root: string, id: string, expected: ExpectedCheckpoint, args: ResolveArgs): Promise<{ ticket: Ticket; rulingId?: string }> {
  const byDefault = args.byDefault === true;
  if (byDefault && (args.response !== undefined || args.ruling !== undefined)) {
    throw new CliValidationError("invalid_input", "by_default_takes_no_response: a resolution by default records the checkpoint's defaultOnSilence; give no response and no ruling with it");
  }
  if (!byDefault && args.response === undefined) {
    throw new CliValidationError("invalid_input", "resolve_needs_response_or_default: give the owner's response, or byDefault to apply the checkpoint's default once it is due");
  }
  if (!byDefault && args.response!.trim().length === 0) throw new CliValidationError("invalid_input", "A checkpoint resolution needs an explicit response");
  const recordedBy = args.ruling ? rulingCreatePreflight(args.ruling.attribution, args.ruling.clientTaskId) : undefined;
  const by = await resolveActor(root, args.actor);
  let out: { ticket: Ticket; rulingId?: string } | undefined;
  await withProjectLock(root, { strict: true }, async ({ state }) => {
    assertCheckpointsEnabled(state);
    // T-567: the question of the checkpoint at the reviewed state is the ruling's
    // context; the triple is checked here and again by the resolution's own checks.
    const reviewed = findTicket(state, id);
    const ruling = args.ruling ? rulingWithQuestion(args.ruling, currentCheckpoint(reviewed, expected)) : undefined;
    const prepared = ruling && recordedBy ? await prepareRulingUnlocked(ruling, recordedBy, state.config, root, [reviewed]) : undefined;
    const { ticket, next, label } = await prepareCheckpointResolutionUnlocked(state, root, id, expected, args, by, prepared?.ruling.id);

    if (!prepared) {
      // ISS-1436: the same checks and record as before, written by the lifecycle authority.
      await writeTicketUnlocked(next, root, { authority: LIFECYCLE_AUTHORITY });
      out = { ticket: next };
      return;
    }

    // ONE transaction under the one lock: the ruling first, the checkpoint
    // last, so an approval never names a ruling that is not on disk. The
    // journal is the only recovery authority (project-loader.ts).
    const ticketOp = await prepareTicketWrite(next, root, { authority: LIFECYCLE_AUTHORITY });
    try {
      recordPrimaryTarget(ticketOp.target);
      await runTransactionUnlocked(root, [prepared.op, { op: "write", ...ticketOp }]);
    } catch (err) {
      // ISS-1399: the marker may not have reached disk, so recovery can roll
      // this resolution back as well as finish it.
      if (err instanceof TransactionRecoveryPendingError && err.phase === "marker-unconfirmed") {
        throw new CliValidationError(
          "io_error",
          `Resolving ${label} with ruling ${prepared.ruling.id}: the resolution may or may not have been applied; the next storybloq command finishes or rolls it back. ` +
            `Then check ${label} and ruling ${prepared.ruling.id} before any retry. ` +
            `Underlying failure: ${err.message}`,
        );
      }
      // ISS-1399: applied; only the journal removal's durability is unconfirmed.
      if (err instanceof TransactionCommittedUnconfirmedError) {
        throw new CliValidationError(
          "io_error",
          `Resolving ${label} with ruling ${prepared.ruling.id}: the resolution was applied, but its final durability step could not be confirmed. ` +
            "Do NOT retry. " +
            `Underlying failure: ${err.message}`,
        );
      }
      if (err instanceof TransactionRecoveryPendingError) {
        throw new CliValidationError(
          "io_error",
          `Resolving ${label} with ruling ${prepared.ruling.id}: the commit had already begun and forward recovery is pending. ` +
            "Do NOT retry: recovery completes this resolution at the next command. " +
            `Underlying failure: ${err.message}`,
        );
      }
      throw err;
    }
    out = { ticket: next, rulingId: prepared.ruling.id };
  });
  if (!out) throw new Error("Checkpoint not resolved");
  return out;
}

// --- change / reopen / retire ---------------------------------------------------------

/**
 * Restates the reviewed content. The revision advances and the digest is
 * recomputed; the old content and any answer to it move into a `changed`
 * event, and the ticket reopens: an answer to other words is not an answer.
 */
export async function changeCheckpoint(root: string, id: string, expected: ExpectedCheckpoint, content: CheckpointContentInput, actor?: string): Promise<Ticket> {
  const by = await resolveActor(root, actor);
  let updated: Ticket | undefined;
  await withProjectLock(root, { strict: true }, async ({ state }) => {
    assertCheckpointsEnabled(state);
    const ticket = findTicket(state, id);
    const cp = currentCheckpoint(ticket, expected);
    assertActive(ticket, cp, "change");
    if (assertEvidenceModeSupported(ticket, "change") === "immutable") await assertStoredRevisions(root, ticket, content.evidenceRefs ?? []);
    updated = await writeChanged(ticket, cp, content, by, state, root);
  });
  if (!updated) throw new Error("Checkpoint not changed");
  return updated;
}

/**
 * The `changed` write: revision and generation advance, the digest is
 * recomputed, the displaced answer moves into history and the ticket reopens.
 */
async function writeChanged(ticket: Ticket, cp: OwnerCheckpoint, content: CheckpointContentInput, by: string, state: ProjectState, root: string): Promise<Ticket> {
  assertWellFormed(content);
  const next = contentOf(content, guidanceOf(content, cp, new Date()));
  const digest = checkpointDigest(next);
  // ISS-1436 J1: restating identical content is the repair for a stamp out of step with the guidance.
  if (digest === cp.digest && checkpointDigest(cp) === cp.digest && !guidanceStampMismatch(ticket)) {
    throw new CliValidationError("invalid_input", `${displayIdOf(ticket)}: the content is unchanged`);
  }
  const at = new Date().toISOString();
  const after = {
    ...without(cp, ["resolution", "question", "criteria", "recommendation", "defaultOnSilence", "dueAt"]),
    ...next,
    revision: nextCounter(cp.revision, "revision"),
    generation: nextCounter(cp.generation, "generation"),
    digest,
  } as OwnerCheckpoint;
  const record = validated({ ...after, history: [...cp.history, historyEntry(after, "changed", by, at, { displaced: cp.resolution })] });
  // ISS-1436: the stamp follows the guidance in the same write, which also repairs a mismatch.
  const base = assertEvidenceModeSupported(ticket, "change");
  return writeCheckpoint(ticket, record, { status: "open", completedDate: null, ...stampFields(base, record) }, state, root);
}

// --- evidence (T-538) -------------------------------------------------------------------

/** Lowercase letters and digits only; anything else (none, spaces, punctuation, overlong) is `bin`. */
function evidenceExtension(file: string): string {
  const ext = extname(file).slice(1).toLowerCase();
  return /^[a-z0-9]{1,16}$/.test(ext) ? ext : "bin";
}

export interface EvidenceArgs {
  readonly file: string;
  readonly actor?: string;
}

export interface EvidenceResult {
  readonly ticket: Ticket;
  /** The project-relative path the record names. */
  readonly ref: string;
  /** True when the record already named this revision, so nothing was written. */
  readonly reused: boolean;
}

/**
 * Adds one immutable evidence revision to an immutable checkpoint. The file
 * is copied to `docs/checkpoints/<id>/<sha256 prefix>.<ext>` by a no-replace
 * create (the source is never moved or edited); a revision already there with
 * the same bytes is reused, other bytes are refused. The ref is then appended
 * by a `changed` write, which voids any approval: the owner answers against
 * the evidence as it now stands. A ref already on the record writes nothing.
 */
export async function addCheckpointEvidence(root: string, id: string, expected: ExpectedCheckpoint, args: EvidenceArgs, hooks: EvidenceIoHooks = {}): Promise<EvidenceResult> {
  const by = await resolveActor(root, args.actor);
  let out: EvidenceResult | undefined;
  await withProjectLock(root, { strict: true }, async ({ state }) => {
    assertCheckpointsEnabled(state);
    const ticket = findTicket(state, id);
    const cp = currentCheckpoint(ticket, expected);
    const label = displayIdOf(ticket);
    assertActive(ticket, cp, "add evidence to");
    const mode = assertEvidenceModeSupported(ticket, "add evidence to");
    if (mode !== "immutable") {
      throw new CliValidationError(
        "conflict",
        `${label} does not use immutable evidence; name its evidence with \`checkpoint change\` instead.`,
      );
    }
    const source = await readEvidenceSource(root, args.file, hooks);
    const digest = createHash("sha256").update(source.bytes).digest("hex");
    const ref = `docs/checkpoints/${ticket.id}/${digest.slice(0, 16)}.${evidenceExtension(source.path)}`;
    await publishEvidenceRevision(root, ticket.id, ref, source.bytes, hooks);
    const target = join(root, ...ref.split("/"));
    recordPrimaryTarget(ticketFilePath(root, ticket.id));
    if (cp.evidenceRefs.includes(ref)) {
      // Not rewritten, but committed with the file: an earlier add without
      // --commit may have left the ref uncommitted.
      recordRequiredCommitTarget(ticketFilePath(root, ticket.id));
      recordRequiredCommitTarget(target);
      out = { ticket, ref, reused: true };
      return;
    }
    const content: CheckpointContentInput = {
      kind: cp.kind,
      ...(cp.question !== undefined && { question: cp.question }),
      ...(cp.criteria !== undefined && { criteria: cp.criteria }),
      evidenceRefs: [...cp.evidenceRefs, ref],
    };
    out = { ticket: await writeChanged(ticket, cp, content, by, state, root), ref, reused: false };
    recordRequiredCommitTarget(target);
  });
  if (!out) throw new Error("Checkpoint evidence not added");
  return out;
}

/** Withdraws the answer: the resolution moves into a `reopened` event and the ticket reopens. */
export async function reopenCheckpoint(root: string, id: string, expected: ExpectedCheckpoint, actor?: string, reason?: string): Promise<Ticket> {
  const by = await resolveActor(root, actor);
  let updated: Ticket | undefined;
  await withProjectLock(root, { strict: true }, async ({ state }) => {
    assertCheckpointsEnabled(state);
    const ticket = findTicket(state, id);
    const cp = currentCheckpoint(ticket, expected);
    assertActive(ticket, cp, "reopen");
    if (cp.resolution === undefined) throw new CliValidationError("conflict", `${displayIdOf(ticket)} has no answer to reopen`);
    const at = new Date().toISOString();
    const after = { ...without(cp, ["resolution"]), generation: nextCounter(cp.generation, "generation") } as OwnerCheckpoint;
    const record = validated({ ...after, history: [...cp.history, historyEntry(after, "reopened", by, at, { reason, displaced: cp.resolution })] });
    updated = await writeCheckpoint(ticket, record, { status: "open", completedDate: null }, state, root);
  });
  if (!updated) throw new Error("Checkpoint not reopened");
  return updated;
}

/**
 * Retires the checkpoint: the question no longer needs an answer. Its
 * dependents unblock; the ticket keeps its status and its file, and a
 * `retired` event records why. Retirement is final.
 */
export async function retireCheckpoint(root: string, id: string, expected: ExpectedCheckpoint, reason: string, actor?: string): Promise<Ticket> {
  if (reason.trim().length === 0) throw new CliValidationError("invalid_input", "Retiring a checkpoint needs a reason");
  const by = await resolveActor(root, actor);
  let updated: Ticket | undefined;
  await withProjectLock(root, { strict: true }, async ({ state }) => {
    assertCheckpointsEnabled(state);
    const ticket = findTicket(state, id);
    const cp = currentCheckpoint(ticket, expected);
    assertActive(ticket, cp, "retire");
    const at = new Date().toISOString();
    const after: OwnerCheckpoint = { ...cp, lifecycle: "retired", retiredAt: at, generation: nextCounter(cp.generation, "generation") };
    const record = validated({ ...after, history: [...cp.history, historyEntry(after, "retired", by, at, { reason })] });
    updated = await writeCheckpoint(ticket, record, {}, state, root);
  });
  if (!updated) throw new Error("Checkpoint not retired");
  return updated;
}

// --- conflict resolution ---------------------------------------------------------------

/**
 * Settles a merge conflict on a checkpoint after `conflicts resolve` applied
 * the selected side to `resolved` (the caller holds the conflict-resolution
 * lock). Validation checks consistency, never "must be approved": the stored
 * digest matches the selected content; lifecycle, status and resolution agree;
 * and a checkpoint any side had is never removed or deleted.
 *
 * The generation advances past every side's (every snapshot the conflict
 * held, the selected record and the ticket on disk), and the discarded side
 * is kept whole in a `conflict-resolved` history entry. A dependent's
 * evidence settled in the same resolution is adopted verbatim from a side,
 * never edited, in the same write. Then, by the selected side:
 *  - approved: the approval does not survive. Its resolution moves into the
 *    history entry and the checkpoint is pending again; the owner answers anew.
 *  - pending: kept pending.
 *  - retired: retirement stands, and a `retirement-adopted` event at the new
 *    generation makes it the effective release generation.
 */
export interface CheckpointSettlement {
  /** The side not selected, kept in history; both sides for a `--value` resolution. */
  readonly discarded: unknown;
  /** Every value each settled conflict held (base, ours, theirs), whole tickets or field values. */
  readonly snapshots: readonly unknown[];
  /** The `checkpointEvidence` each side had, when evidence was part of the conflict. */
  readonly evidenceChoices: readonly unknown[];
  readonly sidesHadCheckpoint: boolean;
  readonly actor: string;
}

export async function settleCheckpointConflict(
  prior: Readonly<Record<string, unknown>>,
  resolved: Record<string, unknown>,
  settlement: CheckpointSettlement,
  root: string,
): Promise<Ticket> {
  const { discarded, snapshots, evidenceChoices, sidesHadCheckpoint, actor } = settlement;
  const label = typeof resolved.displayId === "string" ? resolved.displayId : String(resolved.id);
  const refuse = (why: string): never => {
    throw new CliValidationError("conflict", `Cannot resolve ${label} this way: ${why}`);
  };
  const evidenceChanged = !sameValue(prior.checkpointEvidence, resolved.checkpointEvidence);
  if (evidenceChanged && !evidenceChoices.some((e) => sameValue(e, resolved.checkpointEvidence))) {
    refuse("the selected checkpointEvidence is not either side's; evidence is adopted as a side had it, never edited.");
  }
  // Only this settlement writes a checkpoint and a side's evidence together.
  const authority = evidenceChanged ? CONFLICT_SETTLEMENT_AUTHORITY : LIFECYCLE_AUTHORITY;
  const established = sidesHadCheckpoint || hasOwnerCheckpoint(prior);
  // Deleted by either marker, whenever any version this settlement saw carries a checkpoint.
  const deleting = resolved.lifecycle === "deleted" || (resolved.deletedAt !== undefined && resolved.deletedAt !== null);
  const carriedAnywhere = established || hasOwnerCheckpoint(resolved)
    || snapshots.some((v) => v !== null && typeof v === "object" && hasOwnerCheckpoint(v));
  if (deleting && carriedAnywhere) {
    refuse("an owner checkpoint is never deleted; pick the side that keeps it, and retire it afterwards if it is no longer needed.");
  }
  if (!hasOwnerCheckpoint(resolved)) {
    if (established) refuse("the selected side drops the owner checkpoint, which is never removed; pick the side that keeps it.");
    const next = { ...resolved } as Ticket;
    // T-481: conflict settlement picks a side; it is not an edit, so it never stamps.
    await writeTicketUnlocked(next, root, evidenceChanged ? { authority, touch: false } : { touch: false });
    return next;
  }

  const parsed = OwnerCheckpointSchema.safeParse(resolved.ownerCheckpoint);
  if (!parsed.success) refuse(`the selected checkpoint does not validate (${parsed.error!.issues.map((i) => i.message).join("; ")}).`);
  const sel = parsed.data!;
  if (checkpointDigest(sel) !== sel.digest) refuse("the selected checkpoint's digest does not match its content.");
  const status = resolved.status;
  if (status === "inprogress") refuse("a checkpoint is never in progress.");
  const r = sel.resolution;
  const resolutionCurrent = r !== undefined && r.generation === sel.generation && r.revision === sel.revision && r.digest === sel.digest;
  if (sel.lifecycle === "active") {
    if (r !== undefined && !resolutionCurrent) refuse("the selected answer does not match the selected checkpoint's generation, revision or digest.");
    if (r !== undefined && status !== "complete") refuse("the selected side is answered but its ticket is not complete.");
    if (r === undefined && status === "complete") refuse("the selected side is complete but has no answer.");
  }

  const generationOf = (v: unknown): number => {
    if (v === null || typeof v !== "object") return 0;
    const record = hasOwnerCheckpoint(v) ? (v as { ownerCheckpoint: unknown }).ownerCheckpoint : v;
    const g = (record as { generation?: unknown } | null)?.generation;
    return typeof g === "number" ? g : 0;
  };
  const generation = nextCounter(Math.max(sel.generation, generationOf(prior), ...snapshots.map(generationOf)), "generation");
  const at = new Date().toISOString();
  const approvedSide = sel.lifecycle === "active" && r !== undefined;
  const after = { ...(approvedSide ? without(sel, ["resolution"]) : sel), generation } as OwnerCheckpoint;
  const settled: CheckpointHistoryEntry = {
    ...historyEntry(after, "conflict-resolved", actor, at, approvedSide ? { displaced: r } : undefined),
    discarded,
  };
  const history = [...sel.history, settled];
  if (sel.lifecycle === "retired") history.push(historyEntry(after, "retirement-adopted", actor, at));
  const record = validated({ ...after, history });
  const fields: Record<string, unknown> = approvedSide ? { status: "open", completedDate: null } : {};
  // ISS-1436: the selected side's stamp is restated from its guidance in the same write.
  const mode = parseEvidenceMode(resolved);
  const stamp = mode.kind === "unsupported" ? {} : stampFields(mode.kind, record);
  const next = { ...resolved, ...fields, ...stamp, ownerCheckpoint: record } as Ticket;
  await writeTicketUnlocked(next, root, { authority, touch: false });
  return next;
}
