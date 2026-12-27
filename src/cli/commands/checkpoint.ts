/**
 * T-537 S5: the `checkpoint` command family. Each handler is shared by the CLI
 * and the MCP tools, so the two surfaces refuse and answer the same way. A
 * lifecycle change names the state the caller last saw (generation, revision
 * and digest, as `checkpoint list` or `ticket get` prints them); the handler
 * compares it under the project lock and refuses a stale one.
 */
import { loadProject } from "../../core/project-loader.js";
import {
  addCheckpointEvidence,
  attachCheckpoint,
  changeCheckpoint,
  createCheckpoint,
  reopenCheckpoint,
  resolveCheckpoint,
  retireCheckpoint,
  type CheckpointContentInput,
  type CheckpointEvidenceMode,
  type ExpectedCheckpoint,
} from "../../core/checkpoint-lifecycle.js";
import { filesNotInHeadLine } from "../../core/board-git-state.js";
import { enableCheckpoints, enabledNotInHead } from "../../core/checkpoint-enable.js";
import { CHECKPOINT_KINDS, hasOwnerCheckpoint } from "../../core/owner-checkpoint.js";
import { checkpointSummary, waitingSummaries, type CheckpointSummary } from "../../core/checkpoint-display.js";
import { escapeMarkdownInline, formatCheckpointLine, formatWaiting, successEnvelope } from "../../core/output-formatter.js";
import { sanitizeDisplayText } from "../../core/display-text.js";
import { displayIdOf } from "../../core/resolver.js";
import type { Ticket } from "../../models/ticket.js";
import type { OutputFormat } from "../../models/types.js";
import { CliValidationError, todayISO } from "../helpers.js";
import type { CommandContext, CommandResult } from "../types.js";

function done(verb: string, ticket: Ticket, format: OutputFormat, extra: Record<string, unknown> = {}): CommandResult {
  const summary = checkpointSummary(ticket);
  if (format === "json") return { output: JSON.stringify(successEnvelope({ ...summary, ...extra }), null, 2) };
  return { output: `${verb} ${escapeMarkdownInline(sanitizeDisplayText(displayIdOf(ticket)))}.\n${summary ? formatCheckpointLine(summary) : ""}` };
}

/**
 * ISS-1436 guidance: on a change, an omitted field keeps its value and null
 * clears it (the CLI's --clear-* flags); on create and attach null means absent.
 */
export interface CheckpointGuidanceArgs {
  readonly recommendation?: string | null;
  readonly defaultOnSilence?: string | null;
  readonly dueAt?: string | null;
}

export interface CheckpointContentArgs extends CheckpointGuidanceArgs {
  readonly kind?: string;
  readonly question?: string;
  readonly criteria?: string;
  readonly evidenceRefs?: readonly string[];
}

/** Parses the reviewed content a create, attach or change carries. */
export function checkpointContent(input: CheckpointContentArgs): CheckpointContentInput {
  const kind = input.kind;
  if (kind === undefined || !(CHECKPOINT_KINDS as readonly string[]).includes(kind)) {
    throw new CliValidationError("invalid_input", `A checkpoint kind must be one of: ${CHECKPOINT_KINDS.join(", ")}`);
  }
  if (kind === "decision" && !input.question) throw new CliValidationError("invalid_input", "A decision checkpoint needs a question");
  if (kind === "acceptance" && !input.criteria) throw new CliValidationError("invalid_input", "An acceptance checkpoint needs criteria");
  return {
    kind: kind as CheckpointContentInput["kind"],
    ...(input.question !== undefined ? { question: input.question } : {}),
    ...(input.criteria !== undefined ? { criteria: input.criteria } : {}),
    evidenceRefs: [...(input.evidenceRefs ?? [])],
    ...(input.recommendation !== undefined ? { recommendation: input.recommendation } : {}),
    ...(input.defaultOnSilence !== undefined ? { defaultOnSilence: input.defaultOnSilence } : {}),
    ...(input.dueAt !== undefined ? { dueAt: input.dueAt } : {}),
  };
}

/** The expected state a change names; every part is required. */
export function expectedCheckpoint(input: { generation?: number; revision?: number; digest?: string }): ExpectedCheckpoint {
  const { generation, revision, digest } = input;
  if (!Number.isInteger(generation) || !Number.isInteger(revision) || typeof digest !== "string" || digest.length === 0) {
    throw new CliValidationError(
      "invalid_input",
      "Name the checkpoint state you last saw: generation, revision and digest (from `storybloq checkpoint list` or `ticket get`)",
    );
  }
  return { generation: generation!, revision: revision!, digest };
}

export async function handleCheckpointEnable(format: OutputFormat, root: string, opts: { immutableEvidence?: boolean } = {}): Promise<CommandResult> {
  const immutable = opts.immutableEvidence === true;
  const result = immutable ? await enableCheckpoints(root, undefined, { immutableEvidence: true }) : await enableCheckpoints(root);
  const look = await enabledNotInHead(root, result);
  if (format === "json") {
    const inHead = look === null ? {} : "notChecked" in look ? { commitNotChecked: look.notChecked } : { notCommitted: look };
    return { output: JSON.stringify(successEnvelope({ ...result, ...inHead }), null, 2) };
  }
  const what = immutable ? "Owner checkpoints with immutable evidence" : "Owner checkpoints";
  if (result.status === "already") return { output: `${what} are already enabled.${look ? `\n\n${filesNotInHeadLine(look)}` : ""}` };
  return { output: result.team ? `${what} enabled; .story/config.json and .story/.gitattributes belong in one commit.` : `${what} enabled.` };
}

/** T-538: the one evidence mode a create or attach may name; anything else is refused. */
function evidenceModeOf(value: string | undefined): CheckpointEvidenceMode | undefined {
  if (value === undefined) return undefined;
  if (value !== "immutable") throw new CliValidationError("invalid_input", `Unknown checkpoint evidence mode "${value}": the only mode is immutable`);
  return value;
}

export interface CheckpointCreateInput extends CheckpointGuidanceArgs {
  readonly title: string;
  readonly description?: string;
  readonly phase?: string | null;
  readonly blockedBy?: readonly string[];
  readonly parentTicket?: string | null;
  readonly owner: string;
  readonly kind?: string;
  readonly question?: string;
  readonly criteria?: string;
  readonly evidenceRefs?: readonly string[];
  readonly actor?: string;
  /** T-538: "immutable" stores evidence as content-addressed revisions (schema 5). */
  readonly evidenceMode?: string;
}

export async function handleCheckpointCreate(input: CheckpointCreateInput, format: OutputFormat, root: string): Promise<CommandResult> {
  const ticket = await createCheckpoint(root, {
    title: input.title,
    description: input.description ?? "",
    phase: input.phase ?? null,
    ...(input.blockedBy ? { blockedBy: [...input.blockedBy] } : {}),
    ...(input.parentTicket !== undefined ? { parentTicket: input.parentTicket } : {}),
    owner: input.owner,
    content: checkpointContent(input),
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.evidenceMode !== undefined ? { evidenceMode: evidenceModeOf(input.evidenceMode) } : {}),
  });
  return done("Created checkpoint", ticket, format);
}

export async function handleCheckpointAttach(
  id: string,
  input: CheckpointContentArgs & { owner: string; actor?: string; evidenceMode?: string },
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const ticket = await attachCheckpoint(root, id, {
    owner: input.owner,
    content: checkpointContent(input),
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.evidenceMode !== undefined ? { evidenceMode: evidenceModeOf(input.evidenceMode) } : {}),
  });
  return done("Attached a checkpoint to", ticket, format);
}

export async function handleCheckpointResolve(
  id: string,
  input: {
    generation?: number; revision?: number; digest?: string; response?: string; artifactRef?: string; actor?: string;
    /** ISS-1436: apply the checkpoint's defaultOnSilence once it is due. */
    byDefault?: boolean;
    /** Also record the response as an accepted ruling with this attribution, in the same transaction. */
    rulingAttribution?: string; rulingScopeTags?: readonly string[]; clientTaskId?: string;
    /** T-567: the ruling's context (default: a decision checkpoint's question) and the question-shape opt-out. */
    context?: string; asQuestion?: boolean;
    /** T-567: the ruling's relation to overlapping binding rulings. */
    supersedes?: string; extends?: string[]; unrelated?: boolean;
  },
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const rulingOnly = [input.context, input.asQuestion, input.supersedes, input.extends, input.unrelated];
  if (input.rulingAttribution === undefined && rulingOnly.some((v) => v !== undefined)) {
    throw new CliValidationError("invalid_input", "context, asQuestion, supersedes, extends and unrelated apply only to a ruling; pass rulingAttribution too");
  }
  const { ticket, rulingId } = await resolveCheckpoint(root, id, expectedCheckpoint(input), {
    ...(input.response !== undefined ? { response: input.response } : {}),
    ...(input.byDefault === true ? { byDefault: true } : {}),
    ...(input.artifactRef ? { artifactRef: input.artifactRef } : {}),
    ...(input.actor ? { actor: input.actor } : {}),
    ...(input.rulingAttribution !== undefined
      ? {
          ruling: {
            text: input.response ?? "",
            attribution: input.rulingAttribution,
            date: todayISO(),
            scopeTags: [...(input.rulingScopeTags ?? [])],
            ...(input.context !== undefined ? { context: input.context } : {}),
            ...(input.asQuestion !== undefined ? { asQuestion: input.asQuestion } : {}),
            ...(input.supersedes !== undefined ? { supersedes: input.supersedes } : {}),
            ...(input.extends !== undefined ? { extends: input.extends } : {}),
            ...(input.unrelated !== undefined ? { unrelated: input.unrelated } : {}),
            ...(input.clientTaskId ? { clientTaskId: input.clientTaskId } : {}),
          },
        }
      : {}),
  });
  if (rulingId === undefined) return done("Resolved checkpoint", ticket, format);
  if (format === "json") return done("Resolved checkpoint", ticket, format, { rulingId });
  return done(`Resolved checkpoint (ruling ${rulingId})`, ticket, format);
}

export async function handleCheckpointChange(
  id: string,
  input: CheckpointContentArgs & { generation?: number; revision?: number; digest?: string; actor?: string },
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const ticket = await changeCheckpoint(root, id, expectedCheckpoint(input), checkpointContent(input), input.actor);
  return done("Changed checkpoint", ticket, format);
}

/** T-538: adds one content-addressed evidence revision to an immutable checkpoint. */
export async function handleCheckpointEvidence(
  id: string,
  input: { generation?: number; revision?: number; digest?: string; file?: string; actor?: string },
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  if (input.file === undefined || input.file.length === 0) throw new CliValidationError("invalid_input", "Name the evidence file (--file)");
  const { ticket, ref, reused } = await addCheckpointEvidence(root, id, expectedCheckpoint(input), { file: input.file, ...(input.actor ? { actor: input.actor } : {}) });
  if (format === "json") return done("Added evidence to", ticket, format, { evidenceRef: ref, reused });
  return done(reused ? `Evidence ${ref} is already on` : `Added evidence ${ref} to`, ticket, format);
}

export async function handleCheckpointReopen(
  id: string,
  input: { generation?: number; revision?: number; digest?: string; reason?: string; actor?: string },
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const ticket = await reopenCheckpoint(root, id, expectedCheckpoint(input), input.actor, input.reason);
  return done("Reopened checkpoint", ticket, format);
}

export async function handleCheckpointRetire(
  id: string,
  input: { generation?: number; revision?: number; digest?: string; reason?: string; actor?: string },
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const reason = input.reason?.trim();
  if (!reason) throw new CliValidationError("invalid_input", "Retiring a checkpoint needs a reason");
  const ticket = await retireCheckpoint(root, id, expectedCheckpoint(input), reason, input.actor);
  return done("Retired checkpoint", ticket, format);
}

/** `resolve` restricted to a checkpoint ticket, so a typo cannot settle some other conflict. */
export async function handleCheckpointResolveConflict(
  id: string,
  input: { use?: "ours" | "theirs"; field?: string; value?: unknown; actor?: string },
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const { state } = await loadProject(root);
  const found = state.resolveTicketRef(id);
  if (found.kind !== "found") throw new CliValidationError("not_found", `Ticket ${id} not found`);
  const conflicts = (found.item as Record<string, unknown>)._conflicts;
  const sides = Array.isArray(conflicts) ? (conflicts as Array<Record<string, unknown>>).flatMap((c) => [c.base, c.ours, c.theirs]) : [];
  const carries = hasOwnerCheckpoint(found.item) || sides.some((v) => v !== null && typeof v === "object" && hasOwnerCheckpoint(v));
  if (!carries) throw new CliValidationError("invalid_input", `${id} is not an owner checkpoint; use \`storybloq resolve\` for other conflicts`);
  const { handleResolve } = await import("./conflicts.js");
  return handleResolve(id, root, { ...input, format });
}

export async function handleCheckpointList(format: OutputFormat, root: string, opts: { state?: string } = {}): Promise<CommandResult> {
  const { state } = await loadProject(root);
  const all = state.tickets
    .map((t) => checkpointSummary(t, state))
    .filter((s): s is CheckpointSummary => s !== null)
    .filter((s) => opts.state === undefined || s.state === opts.state);
  if (format === "json") return { output: JSON.stringify(successEnvelope(all), null, 2) };
  if (all.length === 0) return { output: "No owner checkpoints." };
  return { output: all.map(formatCheckpointLine).join("\n") };
}

/** ISS-1436: `storybloq waiting`, the pending owner checkpoints oldest first. */
export function handleWaiting(ctx: CommandContext): CommandResult {
  return { output: formatWaiting(waitingSummaries(ctx.state.tickets, ctx.state), ctx.format) };
}
