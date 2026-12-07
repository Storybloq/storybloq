import { ledgerStateLine } from "../../core/ledger-state.js";
import { proseFields, scanProseHygiene } from "../../core/command-hygiene.js";
import { checkEnum, normaliseEnum, withNotes } from "../../core/input-aliases.js";
import { missingRefResult } from "./missing-ref.js";
import { withListDiagnostics } from "../../core/record-diagnostics.js";
import { oneLine } from "./issue-search.js";
import { todayUtc } from "../../core/ruling-lifecycle.js";
import { matchIssues, matchQueryUsable, precheckPossibleDuplicates, type IssueMatch } from "../../core/issue-match.js";
import { displayIdOf } from "../../core/resolver.js";
import { readyView, type ReadyView } from "../../core/landing-ready.js";
import { receiptsGetView } from "../../core/receipts-page.js";
import { proofView, type ProofView } from "../../core/proof-view.js";
import { gitGetFields, gitMarkdownLine, type GitGetFields } from "../../core/git-facts/facts.js";
import {
  type IssueCreateInput,
  validateIssueCreateSeverity,
  validateIssueCreateDedupeKey,
  validateIssueCreateDisposition,
  validateIssueCreateMetadata,
  validateIssueCreatePhase,
} from "../../core/issue-create-input.js";
import { inferIssuePhase } from "../../autonomous/issue-create-preparation.js";
import { validateProject } from "../../core/validation.js";
import { resolveAndNormalizeTicketRef, resolveAndNormalizeIssueRef, RefResolutionError, ambiguousRefMessage } from "../../core/ref-normalization.js";
import { ProjectState, isDeleted } from "../../core/project-state.js";
import type { UpdateWriteHooks } from "../../core/update-write-hooks.js";
import type { IssueUpdateInput } from "../../core/update-inputs.js";
import {
  withProjectLock,
  withProjectLockForReceipt,
  issueFilePath,
  writeIssueUnlocked,
  deleteIssue,
} from "../../core/project-loader.js";
import { clearSameSessionEarmark } from "../../core/earmarks.js";
import { isNonActionableDisposition } from "../../core/issue-disposition.js";
import { ISSUE_RESOLUTION_KINDS, dispositionRefForm, effectiveResolutionKind, issueJsonBody, resolutionDigest, resolutionKindBindBlocker, type IssueResolutionKind } from "../../core/resolution-kind.js";
import { nextIssueID, allocateTeamIssueId } from "../../core/id-allocation.js";
import { reserveDisplayId } from "../../core/remote-refs.js";
import { checkBranchAllocationWarning } from "../../core/branch-allocation-warning.js";
import { loadItemCitationContext, loadRulingsSafe } from "../../core/ruling-loader.js";
import { computeTargetedActionability } from "../../core/classification-context.js";
import { citationMapFor, resolveEntityCitations, resolveCitesRulingsInput, resolveAddCitesRulingsInput, unionCitations } from "../../core/ruling.js";
import {
  formatIssueList,
  formatIssue,
  formatError,
  successEnvelope,
  ExitCode,
  stripRenderFence,
  isPossibleDuplicateListed,
} from "../../core/output-formatter.js";
import {
  ISSUE_STATUSES,
  ISSUE_SEVERITIES,
  effectivePriority,
  effectiveWaitingOn,
  type IssueStatus,
  type IssueSeverity,
} from "../../models/types.js";
import { ISSUE_DISPOSITIONS,
  type Issue,
  type IssueDisposition,
} from "../../models/issue.js";
import {
  IssueSourceRefError,
  normalizeIssueSourceRefs,
} from "../../core/issue-source-ref.js";
import {
  todayISO,
  CliValidationError,
  assertUpdateHasFields,
  updateHasFields,
  parsePriority,
  parseWaitingOn,
  withPriorityFields,
} from "../helpers.js";
import { applyKeepAbsent, type KeepAbsentOption } from "../../core/keep-absent.js";
import { localDateOf } from "../../core/local-date.js";
import { issueStatusImage } from "../../core/issue-status-image.js";

export { issueStatusImage };
import type { CommandContext, CommandResult } from "../types.js";
import {
  formatMetadataValue,
  getMetadata,
  setMetadata,
  unsetMetadata,
} from "./metadata.js";
import { LANDING_APPEND_AUTHORITY } from "../../core/receipts-guard.js";
import { readAddenda } from "../../core/addenda.js";
import {
  appendContainerRefusal, appendFindingRefusal, appendLocations, appendNewEntryRefusal, type AppendRefusal,
} from "../../core/append-eligibility.js";
import { normalizeLocation } from "../../core/issue-match.js";
import { createHash } from "node:crypto";

export type { IssueCreateInput };

// Re-export for register.ts
export { ISSUE_STATUSES, ISSUE_SEVERITIES };

const ISSUE_CORE_METADATA_KEYS = new Set([
  "id",
  "title",
  "status",
  "severity",
  "components",
  "impact",
  "resolution",
  "location",
  "sourceRefs",
  "dedupeKey",
  "discoveredDate",
  "resolvedDate",
  "relatedTickets",
  "order",
  "phase",
  "createdBy",
  "assignedTo",
  "lastModifiedBy",
  "displayId",
  "previousDisplayIds",
  "rank",
  "lifecycle",
  "_conflicts",
  "createdAt",
  "deletedAt",
  "deletedBy",
  "citesRulings",
  // ISS-1509 B2: written only by the unattended filers; meta unset clears it.
  "possibleDuplicates",
  // T-486: set through `issue update`, which checks them together.
  "disposition",
  "dispositionReason",
  "dispositionRef",
  "dispositionFor",
  "duplicateOf",
  "resolutionKind",
  // T-486 A6: reserved for derived values in JSON output.
  "effective",
  "stored",
  // T-481: set through --priority / --waiting-on, never through meta set;
  // updatedDate is stamped by every write that changes content.
  "priority",
  "waitingOn",
  "updatedDate",
  // C-v4.1 3.4: the append-only fields are never metadata; they change only
  // through receipt add, land and resolve --receipt.
  "receipts",
  "landings",
  "receiptResolutions",
  // ISS-1509: addenda change only through issue append. The one exception,
  // in handleIssueMetaUnset, removes a malformed container.
  "addenda",
]);

function rethrowIssueResolutionError(err: unknown, fallbackMsg: string): never {
  if (err instanceof RefResolutionError) {
    const code = err.reason === "ambiguous" ? "invalid_input" : "not_found";
    throw new CliValidationError(code, err.message);
  }
  throw new CliValidationError("not_found", err instanceof Error ? err.message : fallbackMsg);
}

// --- Read Handlers ---

export function handleIssueList(
  filters: {
    status?: string;
    severity?: string;
    component?: string;
    phase?: string;
    /** T-486: a disposition value, or "none" for issues with no disposition. */
    disposition?: string;
    /** T-486: true keeps actionable issues, false keeps non-actionable ones. */
    actionable?: boolean;
    /** T-486: keeps issues whose resolution kind is effective and equal. */
    resolutionKind?: string;
    /** T-481: through the view, so p2 includes absent. */
    priority?: string;
    /** T-481: through the view, so none includes absent. */
    waitingOn?: string;
    /** ISS-1509 B2: true keeps open issues filed beside possible duplicates; false the rest. */
    possibleDuplicates?: boolean;
  },
  ctx: CommandContext,
): CommandResult {
  let issues = [...ctx.state.activeIssues];
  const priority = filters.priority !== undefined ? parsePriority(filters.priority) : undefined;
  const waitingOn = filters.waitingOn !== undefined ? parseWaitingOn(filters.waitingOn) : undefined;

  if (filters.disposition !== undefined) {
    const wanted = filters.disposition;
    if (wanted !== "none" && !(ISSUE_DISPOSITIONS as readonly string[]).includes(wanted)) {
      throw new CliValidationError(
        "invalid_input",
        `Unknown disposition "${wanted}": must be one of ${ISSUE_DISPOSITIONS.join(", ")}, or none`,
      );
    }
    issues = issues.filter((i) => (wanted === "none" ? i.disposition === undefined : i.disposition === wanted));
  }
  if (filters.actionable !== undefined) {
    const wantActionable = filters.actionable;
    issues = issues.filter((i) => isNonActionableDisposition(i.disposition) !== wantActionable);
  }
  if (filters.resolutionKind !== undefined) {
    const wanted = filters.resolutionKind;
    if (!(ISSUE_RESOLUTION_KINDS as readonly string[]).includes(wanted)) {
      throw new CliValidationError(
        "invalid_input",
        `Unknown resolution kind "${wanted}": must be one of ${ISSUE_RESOLUTION_KINDS.join(", ")}`,
      );
    }
    issues = issues.filter((i) => effectiveResolutionKind(i) === wanted);
  }

  // ISS-1430: a status alias filter is read as canonical, with a note.
  // ISS-1482: and so is any other alias in the table.
  const listNotes: string[] = [];
  if (filters.status) {
    const checked = checkEnum("issue", "status", filters.status);
    if (checked.note) listNotes.push(checked.note);
    filters = { ...filters, status: checked.value as string };
    issues = issues.filter((i) => i.status === filters.status);
  }
  if (filters.severity) {
    const checked = checkEnum("issue", "severity", filters.severity);
    if (checked.note) listNotes.push(checked.note);
    filters = { ...filters, severity: checked.value as string };
    issues = issues.filter((i) => i.severity === filters.severity);
  }
  if (filters.component) {
    issues = issues.filter((i) => i.components.includes(filters.component!));
  }
  // ISS-739: no roadmap validation here, matching handleTicketList; unknown
  // phase yields an empty list; the MCP tool closure validates like ticket_list.
  if (filters.phase) {
    issues = issues.filter((i) => i.phase === filters.phase);
  }
  if (priority !== undefined) {
    issues = issues.filter((i) => effectivePriority(i) === priority);
  }
  if (waitingOn !== undefined) {
    issues = issues.filter((i) => effectiveWaitingOn(i) === waitingOn);
  }
  if (filters.possibleDuplicates !== undefined) {
    const want = filters.possibleDuplicates;
    issues = issues.filter((i) => isPossibleDuplicateListed(i) === want);
  }

  return { output: withNotes(withListDiagnostics(formatIssueList(issues, ctx.format, citationMapFor(issues, loadItemCitationContext(ctx.root, issues))), ctx.format, "issue", ctx.state.excludedIssues), ctx.format, listNotes) };
}

export function handleIssueGet(id: string, ctx: CommandContext, withActionability?: false, receiptsPage?: number, git?: GitGetFields, proof?: ProofView, ready?: ReadyView): CommandResult;
export function handleIssueGet(id: string, ctx: CommandContext, withActionability: boolean, receiptsPage?: number, git?: GitGetFields, proof?: ProofView, ready?: ReadyView): CommandResult | Promise<CommandResult>;
/** T-486 U2-4: async only with actionability (the shared targeted lookup). */
export function handleIssueGet(
  id: string,
  ctx: CommandContext,
  withActionability = false,
  /** C-v4.1 commit 3 (Q6): one page of the record's receipts; omitted, the summary only. */
  receiptsPage?: number,
  /** C-v4.1 commit 4: gitState and lastChanged, read by the async client entry. */
  git?: GitGetFields,
  /** C-v4.1 commit 5 (Q1): present only when the caller passed proofPage. */
  proof?: ProofView,
  /** C-v4.1 commit 6: landingReady, present only when the caller passed candidate. */
  ready?: ReadyView,
): CommandResult | Promise<CommandResult> {
  const result = ctx.state.resolveIssueRef(id);
  if (result.kind === "ambiguous") {
    return {
      output: formatError("invalid_input", ambiguousRefMessage(ctx.state, "issues", id, result.matches), ctx.format),
      exitCode: ExitCode.USER_ERROR,
      errorCode: "invalid_input",
    };
  }
  if (result.kind === "missing") {
    return missingRefResult(ctx.state, "issue", id, ctx.format);
  }
  const item = result.item;
  const rulingCtx = loadItemCitationContext(ctx.root, [item]);
  const receipts = receiptsGetView(item as unknown as Record<string, unknown>, receiptsPage);
  if (!receipts.ok) {
    return { output: formatError("invalid_input", receipts.message, ctx.format), exitCode: ExitCode.USER_ERROR, errorCode: "invalid_input" };
  }
  const render = (actionability?: Awaited<ReturnType<typeof computeTargetedActionability>>): CommandResult => {
    // Pen ruling on plan line 423: a legacy record with no receipts field, read without receiptsPage, keeps main's JSON.
    const withReceipts = receiptsPage !== undefined || Object.prototype.hasOwnProperty.call(item, "receipts");
    const gitJson = { ...(git !== undefined ? { gitState: git.gitState, lastChanged: git.lastChanged, ledgerState: git.ledgerState } : {}), ...(proof !== undefined ? { proof: proof.json } : {}), ...(ready !== undefined ? { landingReady: ready.json } : {}) };
    const extraJsonFields = withReceipts ? { ...actionability, ...gitJson, receipts: receipts.json } : { ...actionability, ...gitJson };
    const text = formatIssue(item, ctx.format, ctx.state, resolveEntityCitations(item, rulingCtx), extraJsonFields);
    const mdExtra = [...(git !== undefined ? [gitMarkdownLine(git), ledgerStateLine(git.ledgerState)] : []), ...receipts.lines, ...(proof !== undefined ? proof.lines : []), ...(ready !== undefined ? ready.lines : [])];
    return { output: ctx.format === "json" || mdExtra.length === 0 ? text : `${text}\n\n${mdExtra.join("\n")}` };
  };
  return withActionability ? computeTargetedActionability(ctx, "issue", item).then(render) : render();
}

/** C-v4.1 commit 4: the get both clients call; reads git facts, then the shared handler. */
export async function handleIssueGetWithGit(id: string, ctx: CommandContext, withActionability = false, receiptsPage?: number, proofPage?: number, candidate?: string): Promise<CommandResult> {
  const found = ctx.state.resolveIssueRef(id);
  const git = found.kind === "found" ? await gitGetFields(ctx.root, ctx.state, found.item.id, issueFilePath(ctx.root, found.item.id)) : undefined;
  const proof = found.kind === "found" && proofPage !== undefined ? await proofView(ctx.root, found.item.id, proofPage) : undefined;
  let ready: ReadyView | undefined;
  if (found.kind === "found" && candidate !== undefined) {
    const v = await readyView(ctx.root, found.item.id, candidate);
    if (!v.ok) return { output: formatError("invalid_input", v.message, ctx.format), exitCode: ExitCode.USER_ERROR, errorCode: "invalid_input" };
    ready = v;
  }
  return handleIssueGet(id, ctx, withActionability, receiptsPage, git, proof, ready);
}

export function handleIssueMetaGet(
  id: string,
  path: string | undefined,
  ctx: CommandContext,
): CommandResult {
  const result = ctx.state.resolveIssueRef(id);
  if (result.kind === "ambiguous") {
    return {
      output: formatError("invalid_input", ambiguousRefMessage(ctx.state, "issues", id, result.matches), ctx.format),
      exitCode: ExitCode.USER_ERROR,
      errorCode: "invalid_input",
    };
  }
  if (result.kind === "missing") {
    return missingRefResult(ctx.state, "issue", id, ctx.format);
  }
  const issue = result.item;
  const metaResult = getMetadata(issue as Record<string, unknown>, path, ISSUE_CORE_METADATA_KEYS);
  if (!metaResult.found) {
    const displayLabel = displayIdOf(issue);
    return {
      output: formatError("not_found", `Metadata path "${path}" not found on issue ${displayLabel}`, ctx.format),
      exitCode: ExitCode.USER_ERROR,
      errorCode: "not_found",
    };
  }
  return { output: formatMetadataValue(metaResult.value, ctx.format) };
}

// --- Write Handlers ---

export function validateAndResolveRelatedTickets(ids: string[], state: ProjectState): string[] {
  const resolved: string[] = [];
  for (const tid of ids) {
    try {
      resolved.push(resolveAndNormalizeTicketRef(state, tid));
    } catch (err) {
      if (err instanceof RefResolutionError) {
        const code = err.reason === "ambiguous" ? "invalid_input" : "not_found";
        throw new CliValidationError(code, err.message);
      }
      throw new CliValidationError("not_found", err instanceof Error ? err.message : `Related ticket ${tid} not found`);
    }
  }
  return resolved;
}

/** Build a multiset of error findings keyed by code|entity|message, with message lookup. */
function buildErrorMultiset(findings: readonly { level: string; code: string; entity: string | null; message: string }[]): { counts: Map<string, number>; messages: Map<string, string> } {
  const counts = new Map<string, number>();
  const messages = new Map<string, string>();
  for (const f of findings) {
    if (f.level !== "error") continue;
    const key = `${f.code}|${f.entity ?? ""}|${f.message}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    messages.set(key, f.message);
  }
  return { counts, messages };
}

/** ISS-065: Only block writes that make the project WORSE. Pre-existing errors pass through. */
export function validatePostWriteIssueState(
  candidate: Issue,
  state: ProjectState,
  isCreate: boolean,
): void {
  validatePostWriteIssueStates([candidate], state, isCreate);
}

/**
 * T-486 U3: the same check over several issues written together. The post
 * state carries every candidate at once, so it is judged once, never against
 * a state that holds only one of them.
 */
export function validatePostWriteIssueStates(
  candidates: readonly Issue[],
  state: ProjectState,
  isCreate: boolean,
): void {
  // Pre-write validation
  const preResult = validateProject(state);
  const { counts: preErrors } = buildErrorMultiset(preResult.findings);

  // Post-write validation
  const existingIssues = [...state.issues];
  for (const candidate of candidates) {
    if (isCreate) {
      existingIssues.push(candidate);
    } else {
      const idx = existingIssues.findIndex((i) => i.id === candidate.id);
      if (idx >= 0) existingIssues[idx] = candidate;
      else existingIssues.push(candidate);
    }
  }
  const postState = new ProjectState({
    tickets: [...state.tickets],
    issues: existingIssues,
    notes: [...state.notes],
    roadmap: state.roadmap,
    config: state.config,
    handoverFilenames: [...state.handoverFilenames],
    omittedTickets: state.omittedTickets,
  });
  const postResult = validateProject(postState);
  const { counts: postErrors, messages: postMessages } = buildErrorMultiset(postResult.findings);

  // Block only if new errors were introduced
  const newErrors: string[] = [];
  for (const [key, postCount] of postErrors) {
    const preCount = preErrors.get(key) ?? 0;
    if (postCount > preCount) {
      newErrors.push(postMessages.get(key) ?? key);
    }
  }
  if (newErrors.length > 0) {
    throw new CliValidationError("validation_failed", `Write would create invalid state: ${newErrors.join("; ")}`);
  }
}

/**
 * ISS-1509 B2: for the unattended filers only (review-lens filing and the
 * deferral drains). Never read from arguments: under refuse it files instead
 * of refusing and records the possible duplicates on the new issue.
 */
/** ISS-1509 B2 (Codex E2): fixed text, never the exception's. */
export const DUPLICATE_CHECK_FAILED_WARNING =
  "The duplicate check failed, so this issue was filed without it (recipeOverrides.duplicatePolicy is refuse).";

export interface IssueCreateInternal {
  readonly recordPossibleDuplicates: true;
}

export async function handleIssueCreate(
  args: IssueCreateInput,
  format: string,
  root: string,
  internal?: IssueCreateInternal,
): Promise<CommandResult> {
  // ISS-1221: the three input checks below are shared with the recovery-record
  // preparer (core/issue-create-input.ts) and stay in this order: severity,
  // the citation check, the dedupe key; the phase once the ledger is locked.
  // ISS-1482: an alias (severity "blocker", and so on) is read as canonical first,
  // so the checks, the dedupe fingerprint and the stored record all see it.
  const createNotes: string[] = [...(args.aliasNotes ?? [])];
  const severityAlias = normaliseEnum("issue", "severity", args.severity);
  if (severityAlias.note) {
    createNotes.push(severityAlias.note);
    args = { ...args, severity: severityAlias.value as string };
  }
  const severityRefusal = validateIssueCreateSeverity(args);
  if (severityRefusal) throw new CliValidationError("invalid_input", severityRefusal.message);
  const citesRulingsResolution = resolveCitesRulingsInput(args.citesRuling, undefined);
  if (!citesRulingsResolution.ok) {
    throw new CliValidationError("invalid_input", citesRulingsResolution.message);
  }

  const dedupeRefusal = validateIssueCreateDedupeKey(args);
  if (dedupeRefusal) throw new CliValidationError("invalid_input", dedupeRefusal.message);

  // ISS-1113: also pre-lock, and through the shared validator, for the same
  // reason as severity -- a disposition the schema would refuse must never
  // reach the write.
  const dispositionRefusal = validateIssueCreateDisposition(args);
  if (dispositionRefusal) throw new CliValidationError("invalid_input", dispositionRefusal.message);

  const metadataRefusal = validateIssueCreateMetadata(args);
  if (metadataRefusal) throw new CliValidationError("invalid_input", metadataRefusal.message);
  if (args.metadata !== undefined && Object.prototype.hasOwnProperty.call(args.metadata, "possibleDuplicates")) {
    throw new CliValidationError("invalid_input", "possibleDuplicates is recorded by storybloq, not set through metadata");
  }
  const priority = args.priority !== undefined ? parsePriority(args.priority) : undefined;
  const waitingOn = args.waitingOn !== undefined ? parseWaitingOn(args.waitingOn) : undefined;

  let createdIssue: Issue | undefined;
  let deduplicated = false;
  let createdInState: ProjectState | undefined;
  let precheckFailed = false;

  await withProjectLock(root, { strict: true }, async ({ state }) => {
    if (args.dedupeKey) {
      const existing = state.activeIssues.find((issue) => issue.dedupeKey === args.dedupeKey);
      if (existing) {
        createdIssue = existing;
        deduplicated = true;
        return;
      }
    }

    let sourceRefs;
    try {
      sourceRefs = args.sourceRefs
        ? await normalizeIssueSourceRefs(root, args.sourceRefs)
        : undefined;
    } catch (err) {
      if (err instanceof IssueSourceRefError) {
        throw new CliValidationError("invalid_input", err.message);
      }
      throw err;
    }

    const phaseRefusal = validateIssueCreatePhase(state, args.phase);
    if (phaseRefusal) throw new CliValidationError("invalid_input", phaseRefusal.message);
    const resolvedRelated = args.relatedTickets.length > 0
      ? validateAndResolveRelatedTickets(args.relatedTickets, state)
      : [];
    // ISS-1203 default, ISS-1221 contract: undefined means infer; an explicit
    // null was resolved by a preparer and is written as is. See inferIssuePhase.
    const effectivePhase = args.phase !== undefined ? args.phase : await inferIssuePhase(state, resolvedRelated, root);

    // ISS-1509 B2: under refuse, the bounded pre-check runs here, after replay
    // and the input checks and before an id is allocated. A matcher fault never
    // blocks filing.
    let recorded: string[] = [];
    if (duplicatePolicyOf(state.config).policy === "refuse" && args.forceNew !== true) {
      let found: IssueMatch[] = [];
      try {
        found = precheckPossibleDuplicates(state.activeIssues, { title: args.title, finding: args.impact.slice(0, 2000), locations: args.location, components: args.components }, todayUtc());
      } catch {
        // Fail open, but say so (Codex E2): a check that keeps failing must not
        // look like a quiet board.
        found = [];
        precheckFailed = true;
      }
      if (found.length > 0) {
        if (internal?.recordPossibleDuplicates === true) {
          recorded = found.map((m) => m.id);
        } else {
          const byId = new Map(state.activeIssues.map((i) => [i.id, i] as const));
          throw new CliValidationError("conflict", duplicateRefusalMessage(found, byId, args.impact, args.location));
        }
      }
    }

    createdInState = state;
    const isTeam = state.config.team?.enabled === true;
    let id: string;
    let displayId: string | undefined;
    if (isTeam) {
      const alloc = allocateTeamIssueId(state.issues);
      id = alloc.id;
      displayId = state.config.team?.idAllocator === "git-refs"
        ? (await reserveDisplayId(root, "issue", state, id)).displayId
        : alloc.displayId;
    } else {
      id = nextIssueID(state.issues);
      displayId = undefined;
    }
    const instant = new Date();
    const createdAt = instant.toISOString();
    const issue: Issue = withPriorityFields<Issue>({
      id,
      ...(displayId != null && { displayId }),
      title: args.title,
      status: "open",
      severity: args.severity as IssueSeverity,
      components: args.components,
      impact: args.impact,
      resolution: null,
      location: args.location,
      ...(sourceRefs && sourceRefs.length > 0 ? { sourceRefs } : {}),
      ...(args.dedupeKey ? { dedupeKey: args.dedupeKey } : {}),
      discoveredDate: localDateOf(instant),
      ...(isTeam && { createdAt }),
      ...(args.createdBy ? { createdBy: args.createdBy } : {}),
      resolvedDate: null,
      relatedTickets: resolvedRelated,
      phase: effectivePhase,
      ...(citesRulingsResolution.citesRulings !== undefined && citesRulingsResolution.citesRulings.length > 0
        && { citesRulings: citesRulingsResolution.citesRulings }),
      // ISS-1113: written ONLY when supplied. A create that says nothing about
      // either must produce the record it produced before this field existed,
      // so neither key appears rather than appearing as null or {}.
      ...(args.disposition !== undefined && { disposition: args.disposition as IssueDisposition }),
      ...(args.metadata !== undefined && { metadata: args.metadata }),
      ...(recorded.length > 0 && { possibleDuplicates: recorded }),
    }, { priority, waitingOn });

    validatePostWriteIssueState(issue, state, true);
    await writeIssueUnlocked(issue, root, { createOnly: true });
    createdIssue = issue;
  });

  if (!createdIssue) throw new Error("Issue not created");
  // ISS-1431 plan A: possible duplicates, advisory only. Run after the lock
  // is released, against the snapshot loaded before the create (the new
  // issue is not in it), with no reread. A failure here never turns a
  // persisted create into a reported failure.
  const possibleDuplicates = !deduplicated && createdInState
    ? possibleDuplicatesOf(createdIssue, createdInState)
    : [];
  const branchWarning = !deduplicated && createdInState
    ? checkBranchAllocationWarning(root, "issue", createdInState, displayIdOf(createdIssue))
    : null;
  const allWarnings = [
    ...(branchWarning ? [branchWarning] : []),
    ...(precheckFailed ? [DUPLICATE_CHECK_FAILED_WARNING] : []),
  ];
  const warnings = allWarnings.length > 0 ? allWarnings : undefined;
  if (format === "json") {
    const envelope = successEnvelope(issueJsonBody(createdIssue)) as unknown as Record<string, unknown>;
    if (possibleDuplicates.length > 0) envelope.possibleDuplicates = possibleDuplicates;
    // The CLI's applyHandlerWarnings leaves any non-standard envelope alone, and
    // the advisory makes this one non-standard: carry the warnings here so they
    // are never dropped (Codex E2). On a standard envelope the result is the same.
    if (warnings) envelope.warnings = warnings;
    return {
      hygiene: scanProseHygiene(proseFields(args, ["title", "impact", "resolution"])),
    output: withNotes(JSON.stringify(
        deduplicated ? { ...envelope, meta: { deduplicated: true } } : envelope,
        null,
        2,
      ), format, createNotes),
      ...(warnings && { warnings }),
    };
  }
  if (deduplicated) {
    return { output: withNotes(`Issue ${displayIdOf(createdIssue)} already exists for dedupe key ${args.dedupeKey}.`, format, createNotes) };
  }
  const advisory = possibleDuplicates.length > 0
    ? `\nPossible duplicates: ${possibleDuplicates.slice(0, 3).map((m) => `${oneLine(m.displayId)} (${oneLine(m.title)})`).join("; ")}. See storybloq issue search.`
    : "";
  return { hygiene: scanProseHygiene(proseFields(args, ["title", "impact", "resolution"])), output: withNotes(`Created issue ${displayIdOf(createdIssue)}: ${createdIssue.title}${advisory}`, format, createNotes), ...(warnings && { warnings }) };
}

/** ISS-1431 plan A: the advisory for a created issue; empty when it cannot match or the matcher fails. */
function possibleDuplicatesOf(issue: Issue, before: ProjectState): IssueMatch[] {
  const query = { title: issue.title, finding: issue.impact.slice(0, 2000), locations: issue.location, components: issue.components, selfId: issue.id };
  if (!matchQueryUsable(query)) return [];
  try {
    return matchIssues(before.activeIssues, query, todayUtc());
  } catch {
    return [];
  }
}

export async function handleIssueUpdate(
  id: string,
  updates: IssueUpdateInput,
  format: string,
  root: string,
  opts?: { clearEarmarkForSession?: string } & UpdateWriteHooks<Issue> & KeepAbsentOption,
): Promise<CommandResult> {
  assertUpdateHasFields(
    updates,
    "issue",
    "status, title, severity, impact, resolution, components, relatedTickets, location, sourceRefs, order, phase, citesRuling, addCitesRuling, clearCitesRulings, resolutionKind, duplicateOf, disposition, dispositionReason, dispositionRef, priority, waitingOn",
  );
  assertDispositionInput(updates);
  const priority = updates.priority !== undefined ? parsePriority(updates.priority) : undefined;
  const waitingOn = updates.waitingOn !== undefined ? parseWaitingOn(updates.waitingOn) : undefined;
  if (updates.resolutionKind !== undefined && !(ISSUE_RESOLUTION_KINDS as readonly string[]).includes(updates.resolutionKind)) {
    throw new CliValidationError(
      "invalid_input",
      `Unknown resolution kind "${updates.resolutionKind}": must be one of ${ISSUE_RESOLUTION_KINDS.join(", ")}`,
    );
  }
  // ISS-1192: same round-trip-growth fix as ticket.ts's description -- an
  // agent that reads the md-rendered impact back and writes it verbatim
  // carries the render fence into storage. Shared by CLI and MCP.
  let impactFenceStripped = false;
  if (updates.impact !== undefined) {
    const stripped = stripRenderFence(updates.impact);
    updates.impact = stripped.text;
    impactFenceStripped = stripped.stripped;
  }
  // ISS-1430: a status alias is read as canonical, with a note in the reply.
  // ISS-1482: and so is any alias in the table, for status and severity.
  const statusNotes: string[] = [...(updates.aliasNotes ?? [])];
  if (updates.status) {
    const checked = checkEnum("issue", "status", updates.status);
    if (checked.note) statusNotes.push(checked.note);
    updates.status = checked.value as string;
  }
  if (updates.severity) {
    const checked = checkEnum("issue", "severity", updates.severity);
    if (checked.note) statusNotes.push(checked.note);
    updates.severity = checked.value as string;
  }
  // ISS-1429: exclusivity is on presence, so it is judged before the replacing form's own checks.
  const addCitesResolution = resolveAddCitesRulingsInput(updates.addCitesRuling, updates.citesRuling, updates.clearCitesRulings);
  if (!addCitesResolution.ok) {
    throw new CliValidationError("invalid_input", addCitesResolution.message);
  }
  const citesRulingsResolution = resolveCitesRulingsInput(updates.citesRuling, updates.clearCitesRulings);
  if (!citesRulingsResolution.ok) {
    throw new CliValidationError("invalid_input", citesRulingsResolution.message);
  }

  let updatedIssue: Issue | undefined;

  await withProjectLock(root, { strict: true }, async ({ state }) => {
    let resolvedId: string;
    try {
      resolvedId = resolveAndNormalizeIssueRef(state, id);
    } catch (err) {
      rethrowIssueResolutionError(err, `Issue ${id} not found`);
    }
    const existing = state.issueByID(resolvedId);
    if (!existing) {
      throw new CliValidationError("not_found", `Issue ${id} not found`);
    }

    await opts?.precondition?.(existing, state);

    // ISS-1397: decided here, on the record this update replaces. When the
    // option drops every field passed, nothing is written and the record is
    // returned as read.
    updates = applyKeepAbsent(existing, updates, opts?.keepAbsent);
    if (!updateHasFields(updates)) {
      updatedIssue = existing;
      return;
    }

    let sourceRefs;
    try {
      sourceRefs = updates.sourceRefs
        ? await normalizeIssueSourceRefs(root, updates.sourceRefs)
        : undefined;
    } catch (err) {
      if (err instanceof IssueSourceRefError) {
        throw new CliValidationError("invalid_input", err.message);
      }
      throw err;
    }

    if (updates.phase !== undefined && updates.phase !== null) {
      if (!state.roadmap.phases.some((p) => p.id === updates.phase)) {
        throw new CliValidationError("invalid_input", `Phase "${updates.phase}" not found in roadmap`);
      }
    }
    const resolvedRelated = updates.relatedTickets
      ? validateAndResolveRelatedTickets(updates.relatedTickets, state)
      : undefined;

    // Status transition with date management (T-481: shared with the issue pick).
    const statusStep = updates.status !== undefined ? issueStatusImage(existing, updates.status as IssueStatus) : existing;

    let issue: Issue = withPriorityFields<Issue>({
      ...statusStep,
      ...(updates.title !== undefined && { title: updates.title }),
      ...(updates.severity !== undefined && { severity: updates.severity as IssueSeverity }),
      ...(updates.impact !== undefined && { impact: updates.impact }),
      ...(updates.resolution !== undefined && { resolution: updates.resolution }),
      ...(updates.components !== undefined && { components: updates.components }),
      ...(resolvedRelated !== undefined && { relatedTickets: resolvedRelated }),
      ...(updates.location !== undefined && { location: updates.location }),
      ...(sourceRefs !== undefined && { sourceRefs }),
      ...(updates.order !== undefined && { order: updates.order }),
      ...(updates.phase !== undefined && { phase: updates.phase }),
      ...(citesRulingsResolution.citesRulings !== undefined && { citesRulings: citesRulingsResolution.citesRulings }),
      // ISS-1429: the union goes through the same built record as the replacing form, so it meets the same guards and stamps.
      ...(addCitesResolution.add !== undefined && { citesRulings: unionCitations(existing.citesRulings, addCitesResolution.add) }),
    }, { priority, waitingOn });

    if (updates.duplicateOf !== undefined) {
      issue = { ...issue, duplicateOf: resolveDuplicateTarget(state, updates.duplicateOf, existing.id) };
    }
    issue = applyResolutionKind(issue, existing, updates.resolutionKind as IssueResolutionKind | undefined, state);
    issue = applyDisposition(issue, updates, state, root);

    if (opts?.clearEarmarkForSession) {
      const { item: next } = clearSameSessionEarmark(issue, opts.clearEarmarkForSession);
      issue = next;
    }

    validatePostWriteIssueState(issue, state, false);
    await writeIssueUnlocked(issue, root, opts);
    updatedIssue = issue;
  });

  if (!updatedIssue) throw new Error("Issue not updated");
  const warnings = impactFenceStripped
    ? ["outer render fence removed; use --format json for round trips"]
    : undefined;
  if (format === "json") {
    return { hygiene: scanProseHygiene(proseFields(updates, ["title", "impact", "resolution"])), output: withNotes(JSON.stringify(successEnvelope(issueJsonBody(updatedIssue)), null, 2), format, statusNotes), ...(warnings && { warnings }) };
  }
  return { hygiene: scanProseHygiene(proseFields(updates, ["title", "impact", "resolution"])), output: withNotes(`Updated issue ${displayIdOf(updatedIssue)}: ${updatedIssue.title}`, format, statusNotes), ...(warnings && { warnings }) };
}

/**
 * T-486 4: `--duplicate-of` stores the canonical id of an existing ticket or
 * issue. A missing, ambiguous or deleted target, or the issue itself, is
 * refused.
 */
export function resolveDuplicateTarget(state: ProjectState, ref: string, selfId: string): string {
  const results = [state.resolveTicketRef(ref), state.resolveIssueRef(ref)];
  if (results.some((r) => r.kind === "ambiguous")) {
    throw new CliValidationError("invalid_input", `--duplicate-of ${ref} is ambiguous; use the canonical id`);
  }
  const found = results.flatMap((r) => (r.kind === "found" ? [r.item] : []));
  if (found.length === 0) throw new CliValidationError("not_found", `--duplicate-of ${ref} names no ticket or issue`);
  if (found.length > 1) throw new CliValidationError("invalid_input", `--duplicate-of ${ref} is ambiguous; use the canonical id`);
  const target = found[0]!;
  if (isDeleted(target)) throw new CliValidationError("invalid_input", `--duplicate-of ${ref} is deleted`);
  if (target.id === selfId) throw new CliValidationError("invalid_input", "--duplicate-of cannot name the issue itself");
  return target.id;
}

/**
 * T-486 4 (R2-12): a disposition is written with its reason and ref, never
 * alone, and clearing takes the evidence with it. Checked before the lock so
 * a refused input writes nothing.
 */
export function assertDispositionInput(updates: { disposition?: string | null; dispositionReason?: string; dispositionRef?: string }): void {
  const { disposition, dispositionReason: reason, dispositionRef: ref } = updates;
  if (disposition === undefined) {
    if (reason !== undefined || ref !== undefined) {
      throw new CliValidationError("invalid_input", "--reason and --ref are written with --disposition; pass the disposition too");
    }
    return;
  }
  if (disposition === null) {
    if (reason !== undefined || ref !== undefined) {
      throw new CliValidationError("invalid_input", "--clear-disposition removes the reason and ref; do not pass --reason or --ref with it");
    }
    return;
  }
  if (!(ISSUE_DISPOSITIONS as readonly string[]).includes(disposition)) {
    throw new CliValidationError("invalid_input", `Unknown disposition "${disposition}": must be one of ${ISSUE_DISPOSITIONS.join(", ")}`);
  }
  const missing = [reason === undefined || reason.trim() === "" ? "--reason" : null, ref === undefined || ref.trim() === "" ? "--ref" : null].filter(Boolean);
  if (missing.length > 0) {
    throw new CliValidationError("invalid_input", `--disposition ${disposition} needs ${missing.join(" and ")}: a disposition is recorded with why and where it was decided`);
  }
}

/**
 * T-486 4: sets or clears the disposition. A set writes the evidence bound to
 * it (`dispositionFor`); a clear deletes all four keys, and `duplicateOf`
 * too unless the issue is resolved as a duplicate.
 */
export function applyDisposition(
  issue: Issue,
  updates: { disposition?: string | null; dispositionReason?: string; dispositionRef?: string; duplicateOf?: string },
  state: ProjectState,
  root: string,
): Issue {
  if (updates.disposition === undefined) return issue;
  const { disposition: _d, dispositionReason: _r, dispositionRef: _f, dispositionFor: _b, ...rest } = issue as Issue & Record<string, unknown>;
  if (updates.disposition === null) {
    if (effectiveResolutionKind(issue as unknown as Record<string, unknown>) === "duplicate") return rest as Issue;
    if (updates.duplicateOf !== undefined) {
      throw new CliValidationError("invalid_input", "--clear-disposition removes duplicateOf unless the issue is resolved as a duplicate; do not pass --duplicate-of with it");
    }
    const { duplicateOf: _dup, ...cleared } = rest as Record<string, unknown>;
    return cleared as Issue;
  }
  const disposition = updates.disposition as IssueDisposition;
  if (disposition === "duplicate") {
    if (!issue.duplicateOf) throw new CliValidationError("invalid_input", "--disposition duplicate needs --duplicate-of");
    resolveDuplicateTarget(state, issue.duplicateOf, issue.id);
  }
  return {
    ...rest,
    disposition,
    dispositionReason: updates.dispositionReason!,
    dispositionRef: resolveDispositionRef(state, root, updates.dispositionRef!.trim()),
    dispositionFor: disposition,
  } as Issue;
}

/**
 * T-486 R2-12: a ref names a ticket, issue, note, lesson or ruling that
 * exists and is not deleted, and the canonical id is stored. A git sha (7 to
 * 40 hex characters) or an https URL is checked by its syntax only.
 */
export function resolveDispositionRef(state: ProjectState, root: string, ref: string): string {
  const form = dispositionRefForm(ref);
  if (form === "sha" || form === "url") return ref;
  if (form === "bad-url") throw new CliValidationError("invalid_input", `--ref ${ref} is not a valid https URL`);
  const results = [state.resolveTicketRef(ref), state.resolveIssueRef(ref), state.resolveNoteRef(ref), state.resolveLessonRef(ref)];
  if (results.some((r) => r.kind === "ambiguous")) {
    throw new CliValidationError("invalid_input", `--ref ${ref} is ambiguous; use the canonical id`);
  }
  const found: Array<{ id: string; lifecycle?: unknown }> = results.flatMap((r) => (r.kind === "found" ? [r.item] : []));
  found.push(...loadRulingsSafe(root).rulings.filter((r) => r.id === ref));
  if (found.length === 0) {
    throw new CliValidationError("not_found", `--ref ${ref} names no ticket, issue, note, lesson or ruling, and is not a git sha or an https URL`);
  }
  if (found.length > 1) throw new CliValidationError("invalid_input", `--ref ${ref} is ambiguous; use the canonical id`);
  if (isDeleted(found[0]!)) throw new CliValidationError("invalid_input", `--ref ${ref} is deleted`);
  return found[0]!.id;
}

/**
 * T-486 4: the kind setter. A kind is written from the post-update issue,
 * bound to its resolvedDate and resolution text. Without a kind, an update
 * that changes the status or the resolution text deletes any stored kind:
 * the closure it described is gone, and leaving it would only be stale.
 */
export function applyResolutionKind(issue: Issue, existing: Issue, kind: IssueResolutionKind | undefined, state: ProjectState): Issue {
  if (kind === undefined) {
    const closureChanged = issue.status !== existing.status || (issue.resolution ?? null) !== (existing.resolution ?? null);
    if (!closureChanged || !Object.prototype.hasOwnProperty.call(issue, "resolutionKind")) return issue;
    const { resolutionKind: _dropped, ...rest } = issue as Issue & { resolutionKind?: unknown };
    return rest as Issue;
  }
  const blocker = resolutionKindBindBlocker(issue);
  if (blocker === "not-resolved") {
    throw new CliValidationError("invalid_input", `--resolution-kind needs a resolved issue; this one is ${issue.status} after the update`);
  }
  if (blocker === "no-resolution") {
    throw new CliValidationError("invalid_input", "--resolution-kind needs a resolution; pass --resolution");
  }
  if (blocker === "no-resolved-date") {
    throw new CliValidationError("invalid_input", "--resolution-kind needs a resolvedDate; reopen and resolve the issue again");
  }
  if (kind === "duplicate") {
    if (!issue.duplicateOf) throw new CliValidationError("invalid_input", "--resolution-kind duplicate needs --duplicate-of");
    resolveDuplicateTarget(state, issue.duplicateOf, issue.id);
  }
  return {
    ...issue,
    resolutionKind: { kind, closedOn: issue.resolvedDate, resolutionDigest: resolutionDigest(issue.resolution) },
  } as Issue;
}

/** ISS-1509: the request an append carries. */
export interface IssueAppendInput {
  readonly finding: string;
  readonly location?: readonly string[];
  readonly appendKey?: string;
  readonly createdBy?: string;
}

import { duplicatePolicyOf } from "../../core/duplicate-policy.js";
import { duplicateRefusalMessage } from "../../core/duplicate-refusal.js";
export { APPEND_FINDING_CHARS, APPEND_LOCATIONS } from "../../core/append-eligibility.js";

/**
 * ISS-1509: append a dated finding to an existing issue. Order inside the
 * one lock: resolve, board safety, replay, status, limits, write. Replay
 * comes first, so an identical retry succeeds whatever the status or count;
 * replay protection covers only entries the issue still holds, so an
 * explicit conflict resolution that discards an entry also discards it.
 */
export async function handleIssueAppend(id: string, input: IssueAppendInput, format: string, root: string): Promise<CommandResult> {
  const finding = input.finding;
  const refuse = (r: AppendRefusal | null) => { if (r) throw new CliValidationError(r.code, r.message); };
  refuse(appendFindingRefusal(finding));
  const locations = appendLocations(input.location);
  let result: { issue: Issue; key: string; replayed: boolean } | undefined;
  await withProjectLock(root, { strict: true }, async ({ state }) => {
    let resolvedId: string;
    try {
      resolvedId = resolveAndNormalizeIssueRef(state, id);
    } catch (err) {
      rethrowIssueResolutionError(err, `Issue ${id} not found`);
    }
    const existing = state.issueByID(resolvedId);
    if (!existing) throw new CliValidationError("not_found", `Issue ${id} not found`);
    const shown = displayIdOf(existing);
    // A record with unresolved conflicts never reaches here: the strict lock refuses the board.
    const view = readAddenda(existing);
    refuse(appendContainerRefusal(view, shown));
    const fingerprint = createHash("sha256").update(JSON.stringify([existing.id, finding, locations, input.createdBy ?? null])).digest("hex");
    const key = input.appendKey ?? fingerprint.slice(0, 16);
    const prior = view.entries.find((e) => e.id === key);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        throw new CliValidationError("conflict", `Append key ${key} was used for a different request on ${shown}; nothing written`);
      }
      result = { issue: existing, key, replayed: true };
      return;
    }
    const entry = {
      id: key, fingerprint, date: todayISO(), text: finding,
      ...(locations.length > 0 ? { location: locations } : {}),
      ...(input.createdBy !== undefined ? { createdBy: input.createdBy } : {}),
    };
    refuse(appendNewEntryRefusal(existing, view, shown, finding, locations, entry));
    const held = new Set(existing.location.map(normalizeLocation));
    const added = locations.filter((l) => !held.has(l));
    const stored = (existing as { addenda?: unknown }).addenda;
    const issue = {
      ...existing,
      addenda: [...(Array.isArray(stored) ? stored : []), entry],
      ...(added.length > 0 ? { location: [...existing.location, ...added] } : {}),
    } as Issue;
    validatePostWriteIssueState(issue, state, false);
    await writeIssueUnlocked(issue, root);
    result = { issue, key, replayed: false };
  });
  if (!result) throw new Error("Issue not appended");
  if (format === "json") {
    return { output: JSON.stringify(successEnvelope({ ...issueJsonBody(result.issue), appended: { id: result.key, replayed: result.replayed } }), null, 2) };
  }
  return { output: `${result.replayed ? "Already appended" : "Appended"} ${result.key} to issue ${displayIdOf(result.issue)}` };
}

export async function handleIssueMetaSet(
  id: string,
  path: string,
  value: unknown,
  format: string,
  root: string,
): Promise<CommandResult> {
  let updatedIssue: Issue | undefined;

  await withProjectLock(root, { strict: true }, async ({ state }) => {
    let resolvedId: string;
    try {
      resolvedId = resolveAndNormalizeIssueRef(state, id);
    } catch (err) {
      rethrowIssueResolutionError(err, `Issue ${id} not found`);
    }
    const existing = state.issueByID(resolvedId);
    if (!existing) {
      throw new CliValidationError("not_found", `Issue ${id} not found`);
    }
    const issue = setMetadata(
      existing as Record<string, unknown>,
      path,
      value,
      ISSUE_CORE_METADATA_KEYS,
    ) as Issue;
    validatePostWriteIssueState(issue, state, false);
    await writeIssueUnlocked(issue, root);
    updatedIssue = issue;
  });

  if (!updatedIssue) throw new Error("Issue metadata not updated");
  if (format === "json") {
    return { output: JSON.stringify(successEnvelope(issueJsonBody(updatedIssue)), null, 2) };
  }
  return { output: `Updated metadata ${path} on issue ${displayIdOf(updatedIssue)}` };
}

export async function handleIssueMetaUnset(
  id: string,
  path: string,
  format: string,
  root: string,
): Promise<CommandResult> {
  let updatedIssue: Issue | undefined;

  await withProjectLock(root, { strict: true }, async ({ state }) => {
    let resolvedId: string;
    try {
      resolvedId = resolveAndNormalizeIssueRef(state, id);
    } catch (err) {
      rethrowIssueResolutionError(err, `Issue ${id} not found`);
    }
    const existing = state.issueByID(resolvedId);
    if (!existing) {
      throw new CliValidationError("not_found", `Issue ${id} not found`);
    }
    // ISS-1509 repair: a malformed addenda container (not an array) can be
    // removed; a valid array never can.
    const repair = path === "addenda" && readAddenda(existing).container === "malformed";
    // ISS-1509 B2: unset is how possibleDuplicates is cleared, once reviewed.
    const clear = path === "possibleDuplicates" && (existing as { possibleDuplicates?: unknown }).possibleDuplicates !== undefined;
    const issue = (repair
      ? (({ addenda: _removed, ...rest }) => rest)(existing as Record<string, unknown>)
      : clear
      ? (({ possibleDuplicates: _cleared, ...rest }) => rest)(existing as Record<string, unknown>)
      : unsetMetadata(existing as Record<string, unknown>, path, ISSUE_CORE_METADATA_KEYS)) as Issue;
    validatePostWriteIssueState(issue, state, false);
    await writeIssueUnlocked(issue, root);
    updatedIssue = issue;
  });

  if (!updatedIssue) throw new Error("Issue metadata not updated");
  if (format === "json") {
    return { output: JSON.stringify(successEnvelope(issueJsonBody(updatedIssue)), null, 2) };
  }
  return { output: `Unset metadata ${path} on issue ${displayIdOf(updatedIssue)}` };
}

export async function handleIssueDelete(
  id: string,
  format: string,
  root: string,
  hard?: boolean,
  displayLabel?: string,
): Promise<CommandResult> {
  const result = await deleteIssue(id, root, { hard });
  // ISS-757: team-mode re-delete of a tombstoned issue is a silent success
  // (exit 0) that preserves the existing tombstone; surface it distinctly.
  if (result.alreadyDeleted) {
    if (format === "json") {
      return { output: JSON.stringify(successEnvelope({ id, deleted: true, alreadyDeleted: true }), null, 2) };
    }
    return { output: `Issue ${displayLabel ?? id} is already deleted; existing tombstone preserved.` };
  }
  if (format === "json") {
    return { output: JSON.stringify(successEnvelope({ id, deleted: true }), null, 2) };
  }
  return { output: `Deleted issue ${displayLabel ?? id}.` };
}

/**
 * ISS-1432: appends one landing receipt to the issue's `landings` metadata.
 * The record is found by its canonical `id` and file path captured before the
 * push, never re-resolved through the display id. A pending transaction
 * journal is refused, not recovered (`withProjectLockForReceipt`).
 */
export async function appendIssueLanding(
  root: string,
  target: { readonly id: string; readonly displayId: string; readonly path: string },
  entry: Record<string, unknown>,
): Promise<void> {
  await withProjectLockForReceipt(root, async ({ state }) => {
    const existing = state.issueByID(target.id);
    if (!existing || displayIdOf(existing) !== target.displayId || issueFilePath(root, existing.id) !== target.path) {
      throw new CliValidationError("conflict", "item changed since preflight");
    }
    const record = existing as Record<string, unknown>;
    const prior = Object.prototype.hasOwnProperty.call(record, "landings") ? record.landings : undefined;
    if (prior !== undefined && !Array.isArray(prior)) {
      throw new CliValidationError("invalid_input", "existing landings is not an array");
    }
    const landings = prior === undefined ? [entry] : [...prior, entry];
    const updated = { ...record, landings } as unknown as Issue;
    validatePostWriteIssueState(updated, state, false);
    await writeIssueUnlocked(updated, root, { receiptsAuthority: LANDING_APPEND_AUTHORITY });
  });
}
