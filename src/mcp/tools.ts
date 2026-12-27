/**
 * MCP tool registration and shared pipeline for storybloq tools.
 *
 * Storybloq tools use a shared read/write pipeline:
 *   loadProject(root) → build CommandContext → call handler → classify result
 */
import { ISSUE_FILING_SHAPE } from "../cli/commands/issue-template.js";
import { handleIssueSearch, refuseMatchWithFilters } from "../cli/commands/issue-search.js";
import type { CheckpointAnswer } from "../core/checkpoint-lifecycle.js";
import { sanitizeDisplayText } from "../core/display-text.js";
import { handleReceiptAdd } from "../cli/commands/receipt.js";
import { BRIEF_BUDGET_MAX, BRIEF_BUDGET_MIN, handleBrief } from "../cli/commands/brief.js";
import { z } from "zod";
import { decorateProseHygiene } from "../core/command-hygiene.js";
import { ISSUE_RESOLUTION_KINDS } from "../core/resolution-kind.js";
import { readFileSync, writeFileSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { ExitCode } from "../core/exit-codes.js";
import { NODE_NAME_REGEX } from "../models/federation-config.js";
import { CROSS_NODE_REF_REGEX } from "../models/ticket.js";
import { resolveNodeRoot, checkNodeWritePermission, readOrchestratorConfig, detectNodeCollision, ORCHESTRATOR_NODE_SENTINEL, type McpToolResult } from "./node-resolution.js";
import { initProject } from "../core/init.js";
import { writeOrchestratorPointer, type OrchestratorLinkResult } from "../core/orchestrator-link.js";
import { handleNodeList } from "../cli/commands/node.js";
import { resolveNodePath } from "../federation/resolver.js";
import { TARGET_WORK_ID_REGEX, LENS_FINDING_DISPOSITIONS, OwnerGoneCandidateTakeoverSchema, OwnerGoneCandidateCancelSchema } from "../autonomous/session-types.js";
import { CLIENT_TASK_ID_PATTERN } from "../autonomous/client-profile.js";
import { evaluateSessionGuard } from "../core/session-guard.js";
import { HEALTH_CHECK_IDS } from "../core/health/types.js";
import type { RegistrationContext } from "./registration-context.js";
export type { RegistrationContext } from "./registration-context.js";
import { findActiveSessionMinimal, readSessionResilient, sessionDir, isLeaseExpired, withSessionLock } from "../autonomous/session.js";
import { citationsForReviewTarget } from "../autonomous/cited-rulings.js";
import { describeBinaryStaleness, withStalenessNote } from "../autonomous/binary-staleness.js";
import { touchLastMcpCallFile } from "../autonomous/liveness.js";
import { registerBusTools } from "./bus-tools.js";
import { withStrictToolSchemas } from "./strict-schemas.js";
import { MilestoneWriteSchema, handleSessionMilestone, utf8ByteLimitedString } from "../cli/commands/session-milestone.js";
import { MAX_GATE_NAME_BYTES, MAX_MILESTONE_NOTE_BYTES } from "../presence/types.js";

// ISS-407: Cache active session dir to avoid O(n) directory scan on every MCP call.
// Expires after 30s -- long enough to amortize hot-path calls, short enough
// to detect session transitions within a reasonable window.
const _SESSION_CACHE_TTL_MS = 30_000;
let _cachedSessionDir: string | null = null;
let _cachedSessionAt = 0;

export function touchMcpLiveness(pinnedRoot: string): void {
  const now = Date.now();
  if (_cachedSessionDir && now - _cachedSessionAt < _SESSION_CACHE_TTL_MS) {
    touchLastMcpCallFile(_cachedSessionDir);
    return;
  }
  const s = findActiveSessionMinimal(pinnedRoot);
  if (s) {
    _cachedSessionDir = sessionDir(pinnedRoot, s.sessionId);
    _cachedSessionAt = now;
    touchLastMcpCallFile(_cachedSessionDir);
  } else {
    _cachedSessionDir = null;
  }
}
import {
  SUBPROCESS_CATEGORIES,
  sanitizeCmd,
  registerSubprocess,
  unregisterSubprocess,
} from "../autonomous/subprocess-registry.js";
import { handlePrepare, handleSynthesize, handleJudge, generateIssueKey, generateReviewFilingKey } from "../autonomous/lens-harness/index.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerLandTool, registerWriteTool, registeredBoardWriteTools } from "./board-write-tools.js";
import { landToolCall } from "./land-tool.js";
import { WRITE_FAMILIES, dispatchWriteFamily, familyDescription, familyInputShape, type WriteFamily } from "./tool-profile.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { activeBoardWriteContext } from "../core/board-write-recorder.js";
import { reportBoardWrite } from "../core/board-git-state.js";

import { loadProject } from "../core/project-loader.js";
import { ProjectLoaderError, INTEGRITY_WARNING_TYPES } from "../core/errors.js";
import { scanLedgerIntegrity } from "../core/ledger-integrity.js";
import { formatLedgerIntegrity } from "../core/output-formatter.js";
import { CliValidationError } from "../cli/helpers.js";
import {
  TICKET_ID_REGEX,
  TICKET_CANONICAL_ID_REGEX,
  NOTE_ID_REGEX,
  LESSON_ID_REGEX,
  NoteIdSchema,
  LessonIdSchema,
  ArrangementIdSchema,
  RulingIdSchema,
  GateAckIdSchema,
  TicketRefSchema,
  IssueRefSchema,
  EARMARK_ROLES,
  TICKET_STATUSES,
  TICKET_TYPES,
  ISSUE_STATUSES,
  ISSUE_SEVERITIES,
  PRIORITIES,
  WAITING_ON,
  NOTE_STATUSES,
  LESSON_STATUSES,
  LESSON_SOURCES,
  type OutputFormat,
} from "../models/types.js";
import type { CommandContext, CommandResult } from "../cli/types.js";
import {
  ISSUE_DISPOSITIONS,
  IssueDedupeKeySchema,
  IssueSourceRefInputSchema,
} from "../models/issue.js";

import { withProjectLock } from "../core/project-loader.js";

// Handler imports -- pure functions, no run.ts side effects
import { handleStatus } from "../cli/commands/status.js";
import { handleRosterList } from "../cli/commands/roster.js";
import { handleValidateWithSourceRefs } from "../cli/commands/validate.js";
import {
  handleHandoverList,
  handleHandoverLatest,
  handleHandoverGet,
} from "../cli/commands/handover.js";
import { handleBlockerList } from "../cli/commands/blocker.js";
import {
  handleTicketList,
  handleTicketGet,
  handleTicketGetWithGit,
  handleTicketListWithGit,
  handleTicketNext,
  handleTicketBlocked,
  handleTicketCreate,
  handleTicketUpdate,
  handleTicketMetaGet,
  handleTicketMetaSet,
  handleTicketMetaUnset,
} from "../cli/commands/ticket.js";
import {
  handleIssueList,
  handleIssueGet,
  handleIssueGetWithGit,
  handleIssueCreate,
  handleIssueUpdate,
  handleIssueMetaGet,
  handleIssueMetaSet,
  handleIssueMetaUnset,
  handleIssueAppend,
} from "../cli/commands/issue.js";
import { handleRecap } from "../cli/commands/recap.js";
import {
  handleNoteList,
  handleNoteGet,
  handleNoteCreate,
  handleNoteUpdate,
} from "../cli/commands/note.js";
// T-473: no MCP list tool -- gate-0 ruled storybloq_status's active-arrangements
// summary covers discovery and T-473 does not ask for MCP-side enumeration.
// CLI `arrangement list` stays (scripting needs it); only MCP drops it.
import {
  handleArrangementGet,
  handleArrangementCreate,
  handleArrangementUpdate,
  handleArrangementRebind,
} from "../cli/commands/arrangement.js";
import { ARRANGEMENT_ROLES, ARRANGEMENT_LIFECYCLE, ArrangementPartyCreateSchema, type ArrangementParty } from "../models/arrangement.js";
import { DuetOperationSchema } from "../models/duet.js";
import { handleDuetCoordinate } from "../cli/commands/duet.js";
// T-476 section 11: unlike T-473/T-474, the ratified plan calls for all four
// verbs on MCP (`storybloq_ruling_{create,get,list,supersede}`) -- citation
// resolution is meant to be discoverable without shelling out to the CLI.
import {
  handleRulingGetWithLedger,
  handleRulingCurrent,
  handleRulingList,
  handleRulingCreate,
  handleRulingSupersede,
  handleRulingPropose,
  handleRulingAccept,
  handleRulingWithdraw,
  handleRulingComplete,
  handleRulingExpire,
  RULING_LIST_FILTERS,
  type RulingListFilter,
} from "../cli/commands/ruling.js";
// T-523: all six capability leaves reach MCP. The inventory's primary consumer
// is the agent deciding whether a task is already built, so a leaf it needs is
// not a terminal-only surface.
import {
  handleCapabilityList,
  handleCapabilityGet,
  handleCapabilityMatch,
  handleCapabilityAdd,
  handleCapabilityUpdate,
  handleCapabilityCheck,
} from "../cli/commands/capability.js";
import { handleProjectionWrite } from "../cli/commands/projection.js";
import {
  handleTermList,
  handleTermGet,
  handleTermMatch,
  handleTermAdd,
  handleTermUpdate,
} from "../cli/commands/term.js";
import { CAPABILITY_STATUSES } from "../models/capability.js";
import { RULING_ATTRIBUTIONS } from "../models/ruling.js";
// T-474: no MCP list tool, same reasoning and same ruling as T-473's
// arrangement list -- list-shaped tools stay CLI-only.
import {
  handleGateAckGet,
  handleGateAckCreate,
  handleGateAckContest,
  confinePlanFile,
} from "../cli/commands/gate-ack.js";
import {
  handleCheckpointAttach,
  handleCheckpointEvidence,
  handleCheckpointChange,
  handleCheckpointCreate,
  handleCheckpointReopen,
  handleCheckpointResolve,
  handleCheckpointRetire,
} from "../cli/commands/checkpoint.js";
import {
  handleEarmarkGet,
  handleEarmarkReserve,
  handleEarmarkAssign,
  handleEarmarkRelease,
} from "../cli/commands/earmark.js";
import {
  handleLessonList,
  handleLessonGet,
  handleLessonDigest,
  handleLessonCreate,
  handleLessonUpdate,
  handleLessonReinforce,
} from "../cli/commands/lesson.js";
import { handleRecommend } from "../cli/commands/recommend.js";
import { handleSnapshot } from "../cli/commands/snapshot.js";
import { handleExport } from "../cli/commands/export.js";
import { handleSelftest } from "../cli/commands/selftest.js";
import { handleHandoverCreate } from "../cli/commands/handover.js";
import { handleAutonomousGuide } from "../autonomous/guide.js";
import { BoundaryWork } from "../core/session-intel/boundary-step.js";
import { applyBannerToMcpText, applyStatusPushesToMcpText, statusPushesFor, tokenPressureBannerFor } from "../core/session-intel/push.js";
import { handleSessionReport } from "../cli/commands/session-report.js";
import {
  handlePhaseList,
  handlePhaseCurrent,
  handlePhaseTickets,
  handlePhaseCreate,
} from "../cli/commands/phase.js";

// --- Error classification ---

/** Infrastructure error codes that warrant isError: true on MCP results. */
const INFRASTRUCTURE_ERROR_CODES: readonly string[] = [
  "io_error",
  "project_corrupt",
  "version_mismatch",
];


/** Consistent error format for all isError: true MCP read responses. */
function formatMcpError(code: string, message: string, format: OutputFormat = "md"): string {
  if (format === "json") {
    return JSON.stringify({ version: 1, error: { code, message } }, null, 2);
  }
  return `[${code}] ${message}`;
}

/**
 * Shared pipeline for all MCP read tools.
 *
 * 1. Load project (permissive mode)
 * 2. Build CommandContext with the requested format (default: "md")
 * 3. Call handler
 * 4. Classify result via errorCode + INFRASTRUCTURE_ERROR_CODES
 * 5. Prepend integrity warning notice if warnings present
 */
export async function runMcpReadTool(
  pinnedRoot: string,
  handler: (ctx: CommandContext) => Promise<CommandResult> | CommandResult,
  effectiveRoot?: string,
  format: OutputFormat = "md",
  // T-501: the usage-cost advisory is attached by the PRIMING call only
  // (`storybloq_status`), never by every read tool -- it is a once-per-session
  // line and any other tool consuming it would spend it where the user is not
  // looking.
  pushes: { readonly usageAdvisory?: boolean } = {},
): Promise<McpToolResult> {
  // Liveness is always anchored to pinnedRoot (the orchestrator), not the effective node root.
  try { touchMcpLiveness(pinnedRoot); } catch { /* best-effort */ }
  const loadRoot = effectiveRoot ?? pinnedRoot;
  try {
    const { state, warnings } = await loadProject(loadRoot);
    const handoversDir = join(loadRoot, ".story", "handovers");
    const ctx: CommandContext = { state, warnings, root: loadRoot, handoversDir, format };

    const result = await handler(ctx);

    // ISS-1430: an excluded record is a tool error (isError) but not an
    // infrastructure failure; the handler's output is already the envelope.
    if (result.errorCode === "invalid_record") {
      return { content: [{ type: "text", text: result.output }], isError: true };
    }

    // Classify: infrastructure errorCode → isError: true
    if (result.errorCode && INFRASTRUCTURE_ERROR_CODES.includes(result.errorCode)) {
      return {
        content: [{ type: "text", text: formatMcpError(result.errorCode, result.output, format) }],
        isError: true,
      };
    }

    // Build output with optional integrity warning prefix. Surface the
    // specific offenders (file path + message) so the user or agent can
    // investigate immediately instead of having to re-run
    // storybloq_validate. C3 phantom-ticket cases (e.g. a stray T-052
    // file from an interrupted session) will name themselves here.
    let text = result.output;
    const integrityWarnings = warnings.filter((w) =>
      (INTEGRITY_WARNING_TYPES as readonly string[]).includes(w.type),
    );
    // T-476 ruling #9: handler-produced render warnings (e.g. a cited
    // ruling's chain state is unverifiable) -- distinct shape (plain
    // strings) from the main ledger's typed integrity warnings above, kept
    // in a separate field rather than conflated into the same array. This
    // block is reached only when the handler did NOT already classify as an
    // error above, so a real failure is never softened by a warning.
    const handlerWarnings = result.warnings ?? [];
    if (integrityWarnings.length > 0 || handlerWarnings.length > 0) {
      if (format === "json") {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        text = JSON.stringify({
          ...parsed,
          ...(integrityWarnings.length > 0 && {
            warnings: integrityWarnings.map((warning) => ({
              type: warning.type,
              file: warning.file,
              message: warning.message,
            })),
          }),
          ...(handlerWarnings.length > 0 && { handlerWarnings }),
          partial: true,
        }, null, 2);
      } else {
        const blocks: string[] = [];
        if (integrityWarnings.length > 0) {
          const details = integrityWarnings
            .slice(0, 5)
            .map((w) => `  - ${w.file}: ${w.message}`)
            .join("\n");
          const more = integrityWarnings.length > 5
            ? `\n  ... and ${integrityWarnings.length - 5} more. Run storybloq_validate for the full list.`
            : "";
          blocks.push(`Warning: ${integrityWarnings.length} item(s) skipped due to data integrity issues:\n${details}${more}`);
        }
        if (handlerWarnings.length > 0) {
          blocks.push(`Warning: ${handlerWarnings.join("; ")}`);
        }
        text = `${blocks.join("\n\n")}\n\n${text}`;
      }
    }

    // T-499: the token-pressure banner for the CALLER's own session, under
    // the binding rule; never on an error result (returned above), never at
    // ok/unknown. md: prefix block; json: sibling key `tokenPressure`.
    // T-501: on the priming call both pushes come from ONE acquisition under
    // one deadline (`statusPushesFor`); every other read tool keeps the
    // pressure banner alone and never touches the advisory.
    const boundaryWork = new BoundaryWork();
    const statusPushes = pushes.usageAdvisory
      ? statusPushesFor(pinnedRoot, { cwd: pinnedRoot, boundaryWork }, "mcp")
      : { banner: tokenPressureBannerFor(pinnedRoot, { cwd: pinnedRoot, boundaryWork }, "mcp"), usage: null };
    text = applyStatusPushesToMcpText(text, format, statusPushes.banner, statusPushes.usage);
    // ISS-1565: behind the text, so a notice is never late or lost because of it.
    boundaryWork.run();
    return { content: [{ type: "text", text }] };
  } catch (err: unknown) {
    if (err instanceof ProjectLoaderError) {
      return { content: [{ type: "text", text: formatMcpError(err.code, err.message, format) }], isError: true };
    }
    if (err instanceof CliValidationError) {
      return { content: [{ type: "text", text: formatMcpError(err.code, err.message, format) }], isError: true };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { content: [{ type: "text", text: formatMcpError("io_error", message, format) }], isError: true };
  }
}

/**
 * Shared pipeline for MCP write tools.
 * Mirrors runMcpReadTool but uses pinnedRoot with withProjectLock for atomicity.
 * The handler receives (root, format) and manages locking internally.
 */
export async function runMcpWriteTool(
  pinnedRoot: string,
  handler: (root: string, format: "md") => Promise<CommandResult>,
  effectiveRoot?: string,
  boardLabel?: string,
): Promise<McpToolResult> {
  try { touchMcpLiveness(pinnedRoot); } catch { /* best-effort */ }
  const writeRoot = effectiveRoot ?? pinnedRoot;
  try {
    const result = await handler(writeRoot, "md");

    if (result.errorCode && INFRASTRUCTURE_ERROR_CODES.includes(result.errorCode)) {
      // ISS-1214: an infrastructure failure is one of the shapes a stale
      // server produces, so this exit needs the note at least as much as the
      // success one below. `withStalenessNote` is byte-identical when
      // staleness is not established.
      return {
        content: [{ type: "text", text: withStalenessNote(formatMcpError(result.errorCode, result.output)) }],
        isError: true,
      };
    }

    // ISS-1107 / node_init: a handler-level error result keeps its own text.
    if (result.isError) {
      return { content: [{ type: "text", text: result.output }], isError: true };
    }

    // ISS-1286: a refusal a handler RETURNS (exit code USER_ERROR, as the
    // catalog, term and node writers do) is a failure. Without this branch it
    // reached an MCP caller as a success that had written nothing.
    if (result.exitCode !== undefined && result.exitCode !== ExitCode.OK) {
      return { content: [{ type: "text", text: result.output }], isError: true };
    }

    // ISS-1481: MCP write replies are text; the hygiene line is appended here, best-effort.
    const output = decorateProseHygiene(result.output, "md", result.hygiene);
    let text = boardLabel ? `${output}\n\nBoard: ${boardLabel}` : output;
    // ISS-1107: a board write tool reports the git state of exactly the files
    // it wrote (and commits them on request), only after an explicit success.
    // No recorder is active for any other caller, so they never get the lines.
    const boardContext = activeBoardWriteContext();
    if (boardContext && !result.errorCode && (result.exitCode === undefined || result.exitCode === 0)) {
      const report = await reportBoardWrite(boardContext);
      if (report.lines.length > 0) text = `${text}\n\n${report.lines.join("\n")}`;
    }
    // ISS-1117: unlike runMcpReadTool, this pipeline never surfaced
    // handler-produced `CommandResult.warnings` to the MCP caller -- a
    // write handler's warning (e.g. arrangement create's identityAnchor
    // shape warning) would reach here and then be silently dropped. Mirrors
    // runMcpReadTool's own `handlerWarnings` prefix block.
    const handlerWarnings = result.warnings ?? [];
    if (handlerWarnings.length > 0) {
      text = `Warning: ${handlerWarnings.join("; ")}\n\n${text}`;
    }
    // T-499: same banner as the read pipeline (write tools are always md).
    const boundaryWork = new BoundaryWork();
    text = applyBannerToMcpText(text, "md", tokenPressureBannerFor(pinnedRoot, { cwd: pinnedRoot, boundaryWork }, "mcp"));
    boundaryWork.run(); // ISS-1565: behind the text, as in the read pipeline
    // ISS-1214: a server binary older than the on-disk build keeps serving
    // writes after a build that changed the presence schema -- the field
    // report's handover_create stamps never landed for exactly that reason,
    // and only review_lenses_prepare's session path ever said so. The check
    // is process-relative (a startup fingerprint against the disk), not
    // session-scoped, so every write tool can carry it. Appended, so each
    // handler's own output stays byte-identical above it.
    const staleNote = describeBinaryStaleness();
    if (staleNote) text = `${text}\n\n${staleNote}`;
    return { content: [{ type: "text", text }] };
  } catch (err: unknown) {
    // ISS-1214: same reasoning as the errorCode exit above -- a thrown write
    // failure is exactly what a stale server produces, so all three throw
    // shapes carry the note when one is established.
    if (err instanceof ProjectLoaderError) {
      return { content: [{ type: "text", text: withStalenessNote(formatMcpError(err.code, err.message)) }], isError: true };
    }
    if (err instanceof CliValidationError) {
      return { content: [{ type: "text", text: withStalenessNote(formatMcpError(err.code, err.message)) }], isError: true };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { content: [{ type: "text", text: withStalenessNote(formatMcpError("io_error", message)) }], isError: true };
  }
}

// --- Tool registration ---

const nodeParam = z
  .string()
  .refine((v) => v === ORCHESTRATOR_NODE_SENTINEL || NODE_NAME_REGEX.test(v), {
    message: `Must be "${ORCHESTRATOR_NODE_SENTINEL}" (the orchestrator's own board) or a node name matching ${NODE_NAME_REGEX}`,
  })
  .optional()
  .describe(
    `Operate on this node's .story/ instead of the orchestrator's own (orchestrator only). Pass "${ORCHESTRATOR_NODE_SENTINEL}" for the orchestrator's own board.`,
  );

function resolveEffectiveRoot(pinnedRoot: string, nodeName?: string): { root: string } | McpToolResult {
  if (!nodeName) return { root: pinnedRoot };
  const resolved = resolveNodeRoot(pinnedRoot, nodeName);
  if (!resolved.ok) {
    return { content: [{ type: "text" as const, text: resolved.error }], isError: true };
  }
  return { root: resolved.root };
}

/**
 * ISS-1074 acceptance 2: names which board a write landed on, but only on an
 * orchestrator project (a plain project has exactly one board -- labeling
 * every write there would be pure noise, violating binding item 5's
 * zero-added-friction rule).
 */
function boardLabelFor(pinnedRoot: string, nodeName?: string): string | undefined {
  const config = readOrchestratorConfig(pinnedRoot);
  if (!config || config.type !== "orchestrator") return undefined;
  return nodeName ?? "the orchestrator board";
}

/**
 * T-520: one line about the upward pointer, appended to whatever `node_init`
 * was already going to say.
 *
 * A failure here is REPORTED, never fatal: the node's `.story/` was created,
 * which is what the caller asked for, and a missing back-pointer degrades to
 * the pre-T-520 behaviour (citations to the root board do not resolve) rather
 * than to anything broken. Silently swallowing it would leave a federation
 * wondering why upward citations never work.
 */
function orchestratorLinkNote(link: OrchestratorLinkResult): string {
  if (link.ok) {
    return link.unchanged
      ? "\nOrchestrator back-pointer already recorded."
      : "\nRecorded the orchestrator back-pointer, so citations to root rulings resolve from this node.";
  }
  return `\nCould not record the orchestrator back-pointer (${link.reason}). Run \`storybloq node link\` in the node to add it; citations to root rulings will not resolve until then.`;
}

/**
 * ISS-1074: the omitted-node ambiguity preflight for mutations against an
 * EXISTING ref (ticket_update, issue_update, and -- from C4 -- the
 * earmark-family mutations). Returns an `McpToolResult` refusal directly
 * (matching `resolveEffectiveRoot`'s own failure shape) when the scan finds
 * more than one candidate board, or cannot rule that out. Never called when
 * `nodeName` is already given (nothing to disambiguate), and a no-op on a
 * non-orchestrator project (`detectNodeCollision` itself short-circuits to
 * "clear" there, per binding item 5).
 */
async function checkNodeCollision(
  pinnedRoot: string,
  nodeName: string | undefined,
  displayId: string,
  isTicketShaped: boolean,
): Promise<McpToolResult | null> {
  if (nodeName) return null;
  const scan = await detectNodeCollision(pinnedRoot, displayId, isTicketShaped);
  if (scan.status === "ambiguous") {
    const boards = scan.candidates.map((c) => c.label).join(", ");
    return {
      content: [{
        type: "text" as const,
        text: `"${displayId}" exists on more than one board (${boards}) and "node" was not specified. Pass node="${ORCHESTRATOR_NODE_SENTINEL}" for the orchestrator board or node=<name> for a node.`,
      }],
      isError: true,
    };
  }
  if (scan.status === "indeterminate") {
    return {
      content: [{
        type: "text" as const,
        text: `Cannot confirm "${displayId}" is unambiguous: ${scan.reason} (unresolved: ${scan.unresolvedNodes.join(", ")}). Pass node= explicitly, or fix the node configuration.`,
      }],
      isError: true,
    };
  }
  return null;
}

function resolveEffectiveRootForWrite(pinnedRoot: string, nodeName?: string): { root: string } | McpToolResult {
  if (!nodeName) return { root: pinnedRoot };
  const config = readOrchestratorConfig(pinnedRoot);
  if (!config) {
    return { content: [{ type: "text" as const, text: "Cannot read orchestrator config" }], isError: true };
  }
  // ISS-1181: node="." is a write to the orchestrator's OWN board, not a
  // cross-node write -- it must not be gated behind `federation.allowNodeWrites`,
  // or enabling federation becomes a prerequisite for editing your own tickets.
  if (nodeName !== ORCHESTRATOR_NODE_SENTINEL && !checkNodeWritePermission(pinnedRoot, config)) {
    return {
      content: [{ type: "text" as const, text: "Node writes disabled. Set `federation.allowNodeWrites: true` in .story/config.json to enable cross-node writes from this orchestrator." }],
      isError: true,
    };
  }
  const resolved = resolveNodeRoot(pinnedRoot, nodeName, config);
  if (!resolved.ok) {
    return { content: [{ type: "text" as const, text: resolved.error }], isError: true };
  }
  return { root: resolved.root };
}

/** ISS-1436: plain cites stay citations; checkpoint-answer entries also answer their checkpoint. */
function rulingCitesArgs(
  cites: ReadonlyArray<string | { ref: string; generation: number; revision: number; digest: string; artifactRef?: string }> | undefined,
): { cites?: string[]; citesAnswers?: CheckpointAnswer[] } {
  if (cites === undefined) return {};
  const plain = cites.filter((c): c is string => typeof c === "string");
  const typed = cites
    .filter((c): c is Exclude<typeof c, string> => typeof c !== "string")
    .map((c) => ({ id: c.ref, generation: c.generation, revision: c.revision, digest: c.digest, ...(c.artifactRef !== undefined ? { artifactRef: c.artifactRef } : {}) }));
  return { cites: plain, ...(typed.length > 0 ? { citesAnswers: typed } : {}) };
}

export function registerAllTools(rawServer: McpServer, pinnedRoot: string, ctx?: RegistrationContext): void {
  // ISS-892: every registration below goes through the strict shim, so an
  // argument the tool does not implement is an error naming the key rather than a
  // silently dropped one. Shadowing the parameter is deliberate: there is no
  // unshimmed `server` left in scope to reach for by accident.
  const server = withStrictToolSchemas(rawServer);

  // ISS-945: a session-scoped write must never materialize a
  // `.story/sessions/<id>/` directory for an id that does not resolve to a
  // real session -- that debris has no age-out and no cleanup command that
  // will touch it (session-scan.ts classifies it as "possibly mid-creation"
  // forever). Gate every such write behind the same existence check
  // `storybloq_register_subprocess` already uses (readSessionResilient).
  function resolveGatedSessionDir(
    sessionId: string | null | undefined,
  ): { dir: string | undefined; unknownId?: string } {
    if (!sessionId) return { dir: undefined };
    const dir = sessionDir(pinnedRoot, sessionId);
    return readSessionResilient(dir) ? { dir } : { dir: undefined, unknownId: sessionId };
  }

  // ISS-945: orders the gate+touch+enqueue-into-handleAutonomousGuide step of
  // concurrent `storybloq_autonomous_guide` calls by CALL order, not by how
  // fast each call's internal `withSessionLock` acquisition happens to
  // resolve. `guideCallQueue` is read and replaced synchronously (no `await`
  // in between), mirroring the same synchronous-enqueue shape guide.ts's own
  // `workspaceLocks` relies on -- so an existence-check gate placed before
  // `handleAutonomousGuide` cannot let a later call's touch overtake an
  // earlier call's and enter the guide's per-workspace queue out of order.
  //
  // This queue waits for each task's ENTIRE `handleAutonomousGuide` call to
  // settle before advancing, not just its gate/touch step. That is a
  // deliberate choice, not an oversight: while call 1 is processing,
  // `lastMcpCall` already reflects call 1's own start-of-turn touch, an
  // accurate "this session had recent MCP activity" signal for the whole
  // window call 1 is legitimately running. A queued call 2 performs its own
  // touch at the start of ITS OWN turn, once call 1 fully settles -- the same
  // liveness guarantee (a call's own touch races its own processing time)
  // that existed before this fix. Splitting the queue to advance early was
  // tried and rejected: call 2's touch would still contend for the same
  // `withSessionLock` call 1's real processing holds for the duration of its
  // work, so an early-advancing queue does not actually deliver a prompt
  // touch in production -- it only appears to under a mock that removes that
  // contention.
  let guideCallQueue: Promise<unknown> = Promise.resolve();
  function runGuideCallInOrder<T>(task: () => Promise<T>): Promise<T> {
    const started = guideCallQueue.then(task, task);
    guideCallQueue = started.then(() => {}, () => {});
    return started;
  }

  // D6: the five Bus tools always register for a full project (degraded no-project
  // mode keeps its two-tool surface elsewhere). When Bus is disabled or the
  // runtime is not initialized, the handlers return setup guidance pointing at
  // `storybloq bus setup`, so a CLI `bus setup` makes the already-running server
  // usable with no restart and no tool-list change.
  registerBusTools(server, pinnedRoot, () => touchMcpLiveness(pinnedRoot));

  // --- No-arg tools ---

  server.registerTool("storybloq_status", {
    description: "Project summary: phase statuses, ticket/issue counts, blockers, current phase",
    inputSchema: {
      format: z.enum(["md", "json"]).optional().describe("default: md"),
      // T-477 section 2.2: mirrors storybloq_session_guard's identical field
      // exactly -- omit to inherit the client's environment identity
      // (CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID); client itself is always
      // inferred (currentStorybloqClient()/STORYBLOQ_CLIENT), never a
      // separate explicit input here.
      clientTaskId: z
        .string()
        .optional()
        .describe("Omit to inherit the client's environment identity (CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID)."),
      // T-320 commit 3: reduced payload, per the ticket's schema. JSON only --
      // set regardless of `format`, since there is no Markdown compact form.
      compact: z.boolean().optional().describe("Reduced JSON payload (T-320); ignores `format`"),
    },
  }, async (args) => {
    // T-320: compact is JSON regardless of `format`, and that has to be
    // decided HERE, before runMcpReadTool -- its usage-advisory/token-
    // pressure pushes (applyStatusPushesToMcpText) append Markdown prose to
    // the text content whenever they fire, which corrupts a compact body if
    // format is still "md" at that point.
    const format = args.compact ? "json" : (args.format ?? "md");
    // T-501: status is the /story priming call, and the only surface that
    // attaches and consumes the usage-cost advisory.
    const result = await runMcpReadTool(pinnedRoot, (ctx) => handleStatus(ctx, args.clientTaskId, { compact: args.compact }), undefined, format, { usageAdvisory: true });
    // ISS-570 G2: prepend update-available notice so /story's first MCP
    // call surfaces 'newer storybloq available' proactively. Synchronous
    // cache read; a background refresh is kicked off so the NEXT status
    // call has fresh data. Dev builds skip the check.
    try {
      const { readUpdateCacheSync, refreshUpdateCacheInBackground } = await import("../core/update-check.js");
      const running = process.env.STORYBLOQ_VERSION ?? "0.0.0-dev";
      const info = readUpdateCacheSync(running);
      refreshUpdateCacheInBackground();
      // format is never "md" when compact is true (forced above), so this
      // condition alone already excludes a compact body from the banner.
      if (format === "md" && info?.updateAvailable && result.content[0]?.type === "text") {
        const banner = `A newer storybloq is available (v${info.latestVersion}). Run \`npm install -g @storybloq/storybloq@latest\` -- the CLI will auto-refresh the /story skill on next invocation.\n\n`;
        return {
          ...result,
          content: [{ type: "text" as const, text: banner + (result.content[0] as { text: string }).text }],
        };
      }
    } catch {
      // Update check is best-effort; never block status output.
    }
    return result;
  });

  server.registerTool("storybloq_phase_list", {
    description: "All phases with derived status (complete/inprogress/notstarted)",
  }, () => runMcpReadTool(pinnedRoot, handlePhaseList));

  server.registerTool("storybloq_phase_current", {
    description: "First non-complete phase with its description",
  }, () => runMcpReadTool(pinnedRoot, handlePhaseCurrent));

  server.registerTool("storybloq_ticket_next", {
    description: "Highest-priority unblocked ticket(s) with unblock impact and umbrella progress",
    inputSchema: {
      count: z.number().int().min(1).max(10).optional()
        .describe("default: 1"),
      node: nodeParam,
    },
  }, (args) => {
    const eff = resolveEffectiveRoot(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpReadTool(pinnedRoot, (ctx) =>
      handleTicketNext(ctx, args.count ?? 1),
    eff.root);
  });

  server.registerTool("storybloq_ticket_blocked", {
    description: "All blocked tickets with their blocking dependencies",
    inputSchema: {
      node: nodeParam,
    },
  }, (args) => {
    const eff = resolveEffectiveRoot(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpReadTool(pinnedRoot, handleTicketBlocked, eff.root);
  });

  server.registerTool("storybloq_handover_list", {
    description: "List handover filenames (newest first)",
  }, () => runMcpReadTool(pinnedRoot, handleHandoverList));

  server.registerTool("storybloq_handover_latest", {
    description: "Content of the most recent handover document(s)",
    inputSchema: {
      count: z.number().int().min(1).max(10).optional().describe("default: 1"),
      brief: z.boolean().optional().describe(
        "A structured record digest (continuation/blocked/owner-gated/carried items plus a trajectory list) instead of full bodies, for every handover in the window",
      ),
      priming: z.boolean().optional().describe(
        "Each handover's full body when it is at most 12,000 bytes, else brief's digest. With brief, brief wins",
      ),
      // ISS-1499 slice B: whose handover line to read (`--as`); omitted, the inherited identity.
      clientTaskId: z.string().optional(),
      // T-498: brief/priming's structured fields (records, index,
      // continuationCandidates, trajectory) have no Markdown rendering for
      // continuationCandidates -- a caller that needs to walk it (or wants
      // the exact HandoverBriefResult shape for cost-measurement/
      // reconciliation) requests "json" explicitly. Omitted, this stays
      // byte-identical to every existing caller (Markdown, as before).
      format: z.enum(["md", "json"]).optional().describe("default: md"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) =>
    handleHandoverLatest(ctx, args.count ?? 1, { brief: args.brief, priming: args.priming, ledger: true, as: args.clientTaskId }),
    undefined, args.format ?? "md",
  ));

  server.registerTool("storybloq_blocker_list", {
    description: "All roadmap blockers with dates and status",
  }, () => runMcpReadTool(pinnedRoot, handleBlockerList));

  registerSessionGuardTool(server, pinnedRoot);
  registerSessionMilestoneTool(server, pinnedRoot);
  registerRosterGetTool(server, pinnedRoot);
  registerDeviceTool(server, pinnedRoot);
  registerSessionIntelTool(server, pinnedRoot);
  registerHealthTool(server, pinnedRoot, ctx?.launchDir ?? realpathSync(process.cwd()));
  registerSetupApplyTool(server, pinnedRoot);
  registerSetupReportTool(server, pinnedRoot);
  registerSetupVerifyTool(server, pinnedRoot);

  server.registerTool("storybloq_validate", {
    description: "Reference integrity + schema checks. Works even when corrupt JSON blocks project loading.",
    inputSchema: {
      format: z.enum(["md", "json"]).optional().describe("default: md"),
      integrityOnly: z.boolean().optional().describe("Scan all .story JSON without loading project state"),
    },
  }, async (args) => {
    const format = args.format ?? "md";
    const integrity = await scanLedgerIntegrity(pinnedRoot, {
      includeAuxiliary: args.integrityOnly === true,
    });
    if (args.integrityOnly || !integrity.valid) {
      try { touchMcpLiveness(pinnedRoot); } catch { /* best-effort */ }
      return {
        content: [{ type: "text" as const, text: formatLedgerIntegrity(integrity, format) }],
        ...(integrity.criticalErrorCount > 0 ? { isError: true } : {}),
      };
    }
    return runMcpReadTool(pinnedRoot, handleValidateWithSourceRefs, undefined, format);
  });

  // --- Parameterized tools ---

  server.registerTool("storybloq_phase_tickets", {
    description: "Leaf tickets for a specific phase, sorted by order",
    inputSchema: {
      phaseId: z.string().describe("e.g. p5b, dogfood"),
      node: nodeParam,
    },
  }, (args) => {
    const eff = resolveEffectiveRoot(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpReadTool(pinnedRoot, (ctx) => {
      // Check phase existence -- return not_found for unknown phase
      const phaseExists = ctx.state.roadmap.phases.some((p) => p.id === args.phaseId);
      if (!phaseExists) {
        return {
          output: `Phase "${args.phaseId}" not found in roadmap.`,
          exitCode: 1 as const,
          errorCode: "not_found" as const,
        };
      }
      return handlePhaseTickets(args.phaseId, ctx);
    }, eff.root);
  });

  server.registerTool("storybloq_ticket_list", {
    description: "List leaf tickets",
    inputSchema: {
      status: z.enum(TICKET_STATUSES).optional(),
      phase: z.string().optional(),
      type: z.enum(TICKET_TYPES).optional(),
      priority: z.enum(PRIORITIES).optional().describe("p2 includes unset"),
      waitingOn: z.enum(WAITING_ON).optional().describe("none includes unset"),
      node: nodeParam,
    },
  }, (args) => {
    const eff = resolveEffectiveRoot(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpReadTool(pinnedRoot, (ctx) => {
      if (args.phase) {
        const phaseExists = ctx.state.roadmap.phases.some((p) => p.id === args.phase);
        if (!phaseExists) {
          return {
            output: `Phase "${args.phase}" not found in roadmap.`,
            exitCode: 1 as const,
            errorCode: "not_found" as const,
          };
        }
      }
      return handleTicketListWithGit(
        { status: args.status, phase: args.phase, type: args.type, priority: args.priority, waitingOn: args.waitingOn },
        ctx,
      );
    }, eff.root);
  });

  server.registerTool("storybloq_ticket_get", {
    description: "Get a ticket by ID (includes umbrella tickets)",
    inputSchema: {
      id: z.string().refine((v) => TICKET_ID_REGEX.test(v) || TICKET_CANONICAL_ID_REGEX.test(v), "Ticket ID").describe("e.g. T-001, T-079b, t-[canonical]"),
      format: z.enum(["md", "json"]).optional().describe("default: md"),
      withActionability: z.boolean().optional(),
      receiptsPage: z.number().optional().describe("Receipts page, 20 per page"),
      proofPage: z.number().optional().describe("Proof evidence page"),
      candidate: z.string().optional().describe("sha or base..head: landingReady"),
      node: nodeParam,
    },
  }, (args) => {
    const eff = resolveEffectiveRoot(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpReadTool(
      pinnedRoot,
      (ctx) => handleTicketGetWithGit(args.id, ctx, args.withActionability ?? false, args.receiptsPage, args.proofPage, args.candidate),
      eff.root,
      args.format ?? (args.withActionability ? "json" : "md"),
    );
  });

  server.registerTool("storybloq_ticket_meta_get", {
    description: "Get custom passthrough metadata for a ticket. Omitting path returns all.",
    inputSchema: {
      id: z.string().refine((v) => TICKET_ID_REGEX.test(v) || TICKET_CANONICAL_ID_REGEX.test(v), "Ticket ID").describe("e.g. T-001, T-079b, t-[canonical]"),
      path: z.string().optional().describe("Dot notation for nested values"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleTicketMetaGet(args.id, args.path, ctx)));

  server.registerTool("storybloq_issue_list", {
    description: "List issues",
    inputSchema: {
      status: z.enum(ISSUE_STATUSES).optional(),
      severity: z.enum(ISSUE_SEVERITIES).optional(),
      component: z.string().optional(),
      phase: z.string().optional().describe("Phase ID"),
      disposition: z.string().optional().describe("Disposition value, or none"),
      actionable: z.boolean().optional().describe("true: actionable only; false: non-actionable only"),
      resolutionKind: z.string().optional().describe("Effective resolution kind"),
      priority: z.enum(PRIORITIES).optional().describe("p2 includes unset"),
      waitingOn: z.enum(WAITING_ON).optional().describe("none includes unset"),
      possibleDuplicates: z.boolean().optional().describe("true: open issues filed beside possible duplicates"),
      match: z.object({
        title: z.string().max(2000).optional(),
        finding: z.string().max(2000).optional(),
        location: z.array(z.string().max(2000)).max(50).optional(),
        components: z.array(z.string().max(2000)).max(50).optional(),
      }).optional().describe("Possible duplicates instead of a list; no other filter"),
      format: z.enum(["md", "json"]).optional().describe("default: md"),
      node: nodeParam,
    },
  }, (args) => {
    const eff = resolveEffectiveRoot(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpReadTool(pinnedRoot, (ctx) => {
      // ISS-1431: match mode, refused with any list filter before the
      // ordinary validation below.
      if (args.match !== undefined) {
        refuseMatchWithFilters(args);
        return handleIssueSearch(args.match, ctx);
      }
      // ISS-739: validate phase at the tool layer like storybloq_ticket_list;
      // the CLI handler itself stays unvalidated for parity with ticket list.
      if (args.phase) {
        const phaseExists = ctx.state.roadmap.phases.some((p) => p.id === args.phase);
        if (!phaseExists) {
          return {
            output: `Phase "${args.phase}" not found in roadmap.`,
            exitCode: 1 as const,
            errorCode: "not_found" as const,
          };
        }
      }
      return handleIssueList(
        { status: args.status, severity: args.severity, component: args.component, phase: args.phase, disposition: args.disposition, actionable: args.actionable, resolutionKind: args.resolutionKind, priority: args.priority, waitingOn: args.waitingOn, possibleDuplicates: args.possibleDuplicates },
        ctx,
      );
    }, eff.root, args.format ?? "md");
  });

  server.registerTool("storybloq_issue_get", {
    description: "Get an issue by ID",
    inputSchema: {
      id: IssueRefSchema.describe("Issue ID (e.g. ISS-001, i-[canonical])"),
      format: z.enum(["md", "json"]).optional().describe("default: md"),
      withActionability: z.boolean().optional(),
      receiptsPage: z.number().optional().describe("Receipts page, 20 per page"),
      proofPage: z.number().optional().describe("Proof evidence page"),
      candidate: z.string().optional().describe("sha or base..head: landingReady"),
      node: nodeParam,
    },
  }, (args) => {
    const eff = resolveEffectiveRoot(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpReadTool(
      pinnedRoot,
      (ctx) => handleIssueGetWithGit(args.id, ctx, args.withActionability ?? false, args.receiptsPage, args.proofPage, args.candidate),
      eff.root,
      args.format ?? (args.withActionability ? "json" : "md"),
    );
  });

  server.registerTool("storybloq_issue_meta_get", {
    description: "Get custom passthrough metadata for an issue. Omitting path returns all.",
    inputSchema: {
      id: IssueRefSchema.describe("Issue ID (e.g. ISS-001, i-[canonical])"),
      path: z.string().optional().describe("Use dot notation for nested values"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleIssueMetaGet(args.id, args.path, ctx)));

  server.registerTool("storybloq_handover_get", {
    description: "Content of a specific handover document by filename",
    inputSchema: {
      filename: z.string().describe("e.g. 2026-03-20-session.md"),
      // T-498: a not_found/io_error result is NOT classified as isError
      // (not_found is a user error, not an INFRASTRUCTURE_ERROR_CODES
      // entry) -- a caller that must machine-detect failure (recovery code,
      // not a human reading Markdown) requests "json" to get the same
      // {version, error:{code,message}} vs {version, data} discriminant
      // every other JSON-mode read tool already uses, instead of string-
      // sniffing an "Error [...]" prefix in Markdown text.
      format: z.enum(["md", "json"]).optional().describe("default: md"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleHandoverGet(args.filename, ctx, { ledger: true }), undefined, args.format ?? "md"));

  // --- T-084: Recap + Snapshot + Export ---

  server.registerTool("storybloq_recap", {
    description: "Session diff -- changes since last snapshot + suggested next actions.",
  }, () => runMcpReadTool(pinnedRoot, handleRecap));

  // ISS-1434: read-only; reads every board without loading or recovering it, and writes nothing.
  server.registerTool("storybloq_watch", {
    description: "What changed in a window: records, landings, silent seats, owner-owed. Read-only; a partial board says so.",
    inputSchema: {
      since: z.string().describe("Window start: ISO time or duration (2h, 1d)"),
      until: z.string().optional().describe("Window end (default now)"),
      node: z.string().optional().describe("Node name, \".\" for this board, or \"all\""),
      format: z.enum(["json", "md"]).optional().describe("Output format (default md)"),
    },
  }, async (args) => {
    // A pure read: no liveness stamp either (pen ruling, ISS-1434 Z1).
    const { runWatch, renderWatch } = await import("../cli/commands/watch.js");
    const out = renderWatch(await runWatch(pinnedRoot, { since: args.since, until: args.until, node: args.node }), args.format ?? "md");
    return { content: [{ type: "text" as const, text: out.text }], ...(out.isError ? { isError: true } : {}) };
  });

  server.registerTool("storybloq_recommend", {
    description: "Context-aware ranked work suggestions mixing tickets and issues",
    inputSchema: {
      count: z.number().int().min(1).max(10).optional()
        .describe("Number of recommendations (default: 5)"),
      node: nodeParam,
    },
  }, (args) => {
    const eff = resolveEffectiveRoot(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    // ISS-1154: json unconditionally, so actionability/excluded/
    // unreadableHandoverCount are always reachable to the MCP caller (the
    // SKILL's Gate B/Part 3 included) -- these are additive JSON fields with
    // no markdown-rendering opt-in gate at this layer (that gate is the
    // CLI's --with-actionability flag instead).
    return runMcpReadTool(pinnedRoot, (ctx) =>
      handleRecommend(ctx, args.count ?? 5),
    eff.root, "json");
  });

  registerWriteTool(server, "storybloq_snapshot", {
    description: "Saves project state to .story/snapshots/ for session diffs.",
  }, () => runMcpWriteTool(pinnedRoot, handleSnapshot));

  server.registerTool("storybloq_export", {
    description: "Self-contained project document for sharing",
    inputSchema: {
      phase: z.string().optional().describe("Export a single phase by ID"),
      all: z.boolean().optional().describe("Export entire project"),
    },
  }, (args) => {
    if (!args.phase && !args.all) {
      return Promise.resolve({
        content: [{ type: "text" as const, text: formatMcpError("invalid_input", "Specify either phase or all") }],
        isError: true,
      });
    }
    if (args.phase && args.all) {
      return Promise.resolve({
        content: [{ type: "text" as const, text: formatMcpError("invalid_input", "Arguments phase and all are mutually exclusive") }],
        isError: true,
      });
    }
    const mode = args.all ? "all" : "phase";
    const phaseId = args.phase ?? null;
    return runMcpReadTool(pinnedRoot, (ctx) => handleExport(ctx, mode as "all" | "phase", phaseId));
  });

  registerWriteTool(server, "storybloq_handover_create", {
    description: "Create a handover document from markdown content",
    inputSchema: {
      content: z.string(),
      slug: z.string().optional().describe("Slug for filename (e.g. phase5b-wrapup). Default: session"),
      // ISS-1499 slice B: whose handover line this create continues (`--as`).
      clientTaskId: z.string().optional(),
    },
  }, (args) => {
    if (!args.content?.trim()) {
      return Promise.resolve({
        content: [{ type: "text" as const, text: formatMcpError("invalid_input", "Handover content is empty") }],
        isError: true,
      });
    }
    return runMcpWriteTool(pinnedRoot, (root) =>
      // ISS-1214: naming the surface is what lets the reply report an unbound
      // MCP caller (never silent here) and assert a stale server only when
      // one was actually established.
      handleHandoverCreate(args.content, args.slug ?? "session", "md", root, { surface: "mcp" },
        args.clientTaskId === undefined ? null : { as: args.clientTaskId }),
    );
  });

  // --- Ticket write tools ---

  registerWriteTool(server, "storybloq_ticket_create", {
    description: "Create a new ticket. Concurrent creates get distinct sequential IDs.",
    inputSchema: {
      title: z.string(),
      type: z.enum(TICKET_TYPES),
      phase: z.string().nullable().optional().describe("Omit to default to the current phase when the project has phases; null leaves the ticket unphased."),
      description: z.string().optional(),
      blockedBy: z.array(TicketRefSchema).optional(),
      parentTicket: TicketRefSchema.optional().describe("Makes this a sub-ticket"),
      citesRuling: z.array(RulingIdSchema).optional().describe("Ruling IDs this ticket cites"),
      priority: z.enum(PRIORITIES).optional().describe("How soon; unset reads as p2"),
      waitingOn: z.enum(WAITING_ON).optional().describe("Who it waits on; none removes it"),
      node: nodeParam,
    },
  }, (args) => {
    const eff = resolveEffectiveRootForWrite(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpWriteTool(pinnedRoot, (root, format) =>
    handleTicketCreate(
      {
        title: args.title,
        type: args.type,
        phase: args.phase,
        description: args.description ?? "",
        blockedBy: args.blockedBy ?? [],
        parentTicket: args.parentTicket ?? null,
        citesRuling: args.citesRuling,
        priority: args.priority,
        waitingOn: args.waitingOn,
      },
      format,
      root,
    ), eff.root, boardLabelFor(pinnedRoot, args.node));
  });

  registerWriteTool(server, "storybloq_ticket_update", {
    description: "Update an existing ticket",
    inputSchema: {
      id: z.string().refine((v) => TICKET_ID_REGEX.test(v) || TICKET_CANONICAL_ID_REGEX.test(v), "Ticket ID").describe("e.g. T-001, t-[canonical]"),
      status: z.enum(TICKET_STATUSES).optional(),
      title: z.string().optional(),
      type: z.enum(TICKET_TYPES).optional(),
      order: z.number().int().optional(),
      description: z.string().optional(),
      phase: z.string().nullable().optional().describe("Null to clear."),
      parentTicket: TicketRefSchema.nullable().optional().describe("Null to clear."),
      blockedBy: z.array(TicketRefSchema).optional(),
      addBlockedBy: z.array(TicketRefSchema).optional().describe("Added to the existing blockedBy, under the lock. Not with blockedBy."),
      crossNodeBlockedBy: z.array(z.string().regex(CROSS_NODE_REF_REGEX)).nullable().optional().describe("e.g. engine:T-061. Null to clear."),
      force: z.boolean().optional().describe("Bypass the ownership guard: complete a ticket claimed by another session, or reopen a complete one (ISS-981). Does not take over a claim; reopening leaves existing claim material unchanged."),
      citesRuling: z.array(RulingIdSchema).optional().describe("Replaces existing cited rulings. Mutually exclusive with clearCitesRulings."),
      clearCitesRulings: z.boolean().optional().describe("Clear all cited rulings"),
      addCitesRuling: z.array(RulingIdSchema).optional().describe("Added to the existing cited rulings. Not with citesRuling or clearCitesRulings."),
      resolutionKind: z.enum(["withdrawn"]).optional().describe(
        "Close the ticket as withdrawn, not delivered. Needs reason and a complete ticket (pass status complete to complete it now). " +
          "Refused while a live ticket waits on it or on an umbrella above it. Without it, status complete on a withdrawn ticket makes it delivered, and reopening drops the withdrawal.",
      ),
      reason: z.string().min(1).optional().describe("Why the ticket is withdrawn. Only with resolutionKind."),
      noGitCheck: z.boolean().optional().describe("Skip the completion git check"),
      priority: z.enum(PRIORITIES).optional().describe("How soon; unset reads as p2"),
      waitingOn: z.enum(WAITING_ON).optional().describe("Who it waits on; none removes it"),
      node: nodeParam,
    },
  }, async (args) => {
    const collision = await checkNodeCollision(pinnedRoot, args.node, args.id, true);
    if (collision) return collision;
    const eff = resolveEffectiveRootForWrite(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpWriteTool(pinnedRoot, (root, format) =>
      handleTicketUpdate(
        args.id,
        {
          status: args.status,
          title: args.title,
          type: args.type,
          order: args.order,
          description: args.description,
          phase: args.phase,
          parentTicket: args.parentTicket,
          blockedBy: args.blockedBy,
          addBlockedBy: args.addBlockedBy,
          crossNodeBlockedBy: args.crossNodeBlockedBy,
          citesRuling: args.citesRuling,
          clearCitesRulings: args.clearCitesRulings,
          addCitesRuling: args.addCitesRuling,
          ...(args.noGitCheck === true ? { noGitCheck: true } : {}),
          resolutionKind: args.resolutionKind,
          reason: args.reason,
          priority: args.priority,
          waitingOn: args.waitingOn,
        },
        format,
        root,
        args.force,
      ),
    eff.root, boardLabelFor(pinnedRoot, args.node));
  });

  registerWriteTool(server, "storybloq_ticket_meta_set", {
    description: "Set custom passthrough metadata on a ticket. Core ticket fields are protected.",
    inputSchema: {
      id: z.string().refine((v) => TICKET_ID_REGEX.test(v) || TICKET_CANONICAL_ID_REGEX.test(v), "Ticket ID").describe("e.g. T-001, t-[canonical]"),
      path: z.string().describe("Dot notation for nested values"),
      value: z.unknown().describe("Must be JSON-compatible"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleTicketMetaSet(args.id, args.path, args.value, format, root),
  ));

  registerWriteTool(server, "storybloq_ticket_meta_unset", {
    description: "Unset custom passthrough metadata on a ticket. Core ticket fields are protected.",
    inputSchema: {
      id: z.string().refine((v) => TICKET_ID_REGEX.test(v) || TICKET_CANONICAL_ID_REGEX.test(v), "Ticket ID").describe("e.g. T-001, t-[canonical]"),
      path: z.string().describe("Dot notation for nested values"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleTicketMetaUnset(args.id, args.path, format, root),
  ));

  // C-v4.1 commit 3: the same handler as `storybloq receipt add`.
  registerWriteTool(server, "storybloq_receipt_add", {
    description: "Append a proof receipt (test, mutant, review or device) to a ticket or issue. The tool fills id, repo, revisions, observation and recordedAt/By.",
    inputSchema: {
      target: z.string().describe("Ticket or issue id"),
      kind: z.string().describe("test, mutant, review or device"),
      sha: z.string().describe("Full commit id"),
      result: z.string().describe("pass, fail or error"),
      base: z.string().optional().describe("review: full base id of the range"),
      unitRef: z.string().optional().describe("device: the unit proved"),
      covers: z.array(z.string()).optional().describe("device: children proved"),
      attestation: z.object({ builtFromSha: z.string(), builtClean: z.boolean() }).strict().optional().describe("test, device: required"),
      supersedes: z.array(z.string()).optional().describe("Receipt ids this replaces (same record and kind)"),
      data: z.record(z.unknown()).optional().describe("Per-kind counts or review details"),
      command: z.string().optional(),
      evidence: z.string().optional().describe("Repo-relative path or sha256"),
      repo: z.string().optional().describe("Registry alias of the sha's repo; default this board"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleReceiptAdd(root, args as Record<string, unknown>, format)));

  // ISS-1488: land one reviewed commit after the same gates as `storybloq land`.
  registerLandTool(server, "storybloq_land", {
    description: "Push one reviewed commit to a git remote after checks, as storybloq land. A hold is isError; data.held names step and reason. held.outcomeUnknown true: the push may have landed; verify the remote before retrying. Status landed with a failed receipt: the push succeeded. Never forces. Plain land leaves its receipt uncommitted; close puts it in the closing commit.",
    inputSchema: {
      sha: z.string().describe("Commit to land, or base..head (linear)"),
      remote: z.string().optional().describe("default origin"),
      branch: z.string().optional().describe("default main"),
      repo: z.string().optional().describe("Repository to land from; default this project"),
      item: z.string().optional().describe("Ticket or issue for the landing receipt"),
      close: z.boolean().optional().describe("With item: complete it in a closing commit pushed with the range"),
      trailerPatterns: z.array(z.string()).optional(),
      hygienePatterns: z.array(z.string()).optional().describe("name=regex"),
      noSecretsScan: z.boolean().optional(),
    },
  }, (args) => landToolCall(pinnedRoot, args));

  // --- Issue write tools ---

  registerWriteTool(server, "storybloq_issue_create", {
    description: `Create a new issue. Concurrent creates get distinct sequential IDs. ${ISSUE_FILING_SHAPE}`,
    inputSchema: {
      title: z.string(),
      severity: z.enum(ISSUE_SEVERITIES),
      impact: z.string(),
      components: z.array(z.string()).optional(),
      relatedTickets: z.array(TicketRefSchema).optional(),
      location: z.array(z.string()).optional().describe("File locations"),
      sourceRefs: z.array(IssueSourceRefInputSchema).optional().describe("Missing hashes are captured from the reviewed revision or working tree."),
      dedupeKey: IssueDedupeKeySchema.optional().describe("A repeated create returns the existing issue."),
      createdBy: z.string().min(1).max(256).optional(),
      phase: z.string().optional().describe("Phase ID"),
      citesRuling: z.array(RulingIdSchema).optional().describe("Ruling IDs this issue cites"),
      priority: z.enum(PRIORITIES).optional().describe("How soon; unset reads as p2"),
      waitingOn: z.enum(WAITING_ON).optional().describe("Who it waits on; none removes it"),
      forceNew: z.boolean().optional().describe("File despite possible duplicates (refuse policy)"),
      node: nodeParam,
    },
  }, (args) => {
    const eff = resolveEffectiveRootForWrite(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpWriteTool(pinnedRoot, (root, format) =>
      handleIssueCreate(
        {
          title: args.title,
          severity: args.severity,
          impact: args.impact,
          components: args.components ?? [],
          relatedTickets: args.relatedTickets ?? [],
          location: args.location ?? [],
          sourceRefs: args.sourceRefs,
          dedupeKey: args.dedupeKey,
          createdBy: args.createdBy,
          phase: args.phase,
          citesRuling: args.citesRuling,
          priority: args.priority,
          waitingOn: args.waitingOn,
          forceNew: args.forceNew,
        },
        format,
        root,
      ),
    eff.root, boardLabelFor(pinnedRoot, args.node));
  });

  registerWriteTool(server, "storybloq_issue_update", {
    description: "Update an existing issue",
    inputSchema: {
      id: IssueRefSchema.describe("Issue ID (e.g. ISS-001, i-[canonical])"),
      status: z.enum(ISSUE_STATUSES).optional(),
      title: z.string().optional(),
      severity: z.enum(ISSUE_SEVERITIES).optional(),
      impact: z.string().optional(),
      resolution: z.string().nullable().optional().describe("null clears the resolution"),
      components: z.array(z.string()).optional(),
      relatedTickets: z.array(TicketRefSchema).optional(),
      location: z.array(z.string()).optional().describe("File locations"),
      sourceRefs: z.array(IssueSourceRefInputSchema).optional().describe("Replaces existing source refs"),
      order: z.number().int().optional(),
      phase: z.string().nullable().optional().describe("Phase ID; null clears the phase"),
      citesRuling: z.array(RulingIdSchema).optional().describe("Replaces existing cited rulings. Mutually exclusive with clearCitesRulings."),
      clearCitesRulings: z.boolean().optional().describe("Clear all cited rulings"),
      addCitesRuling: z.array(RulingIdSchema).optional().describe("Added to the existing cited rulings. Not with citesRuling or clearCitesRulings."),
      resolutionKind: z.enum(ISSUE_RESOLUTION_KINDS).optional().describe("Why the issue was closed; needs a resolved issue with a resolution"),
      duplicateOf: z.string().optional().describe("Ticket or issue this one duplicates"),
      disposition: z.enum(ISSUE_DISPOSITIONS).nullable().optional().describe("Why this issue is not work; needs dispositionReason and dispositionRef. null clears all three"),
      dispositionReason: z.string().optional().describe("Why the disposition holds"),
      dispositionRef: z.string().optional().describe("Where it was decided: an item id, git sha or https URL"),
      priority: z.enum(PRIORITIES).optional().describe("How soon; unset reads as p2"),
      waitingOn: z.enum(WAITING_ON).optional().describe("Who it waits on; none removes it"),
      node: nodeParam,
    },
  }, async (args) => {
    const collision = await checkNodeCollision(pinnedRoot, args.node, args.id, false);
    if (collision) return collision;
    const eff = resolveEffectiveRootForWrite(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpWriteTool(pinnedRoot, (root, format) =>
      handleIssueUpdate(
        args.id,
        {
          status: args.status,
          title: args.title,
          severity: args.severity,
          impact: args.impact,
          resolution: args.resolution,
          components: args.components,
          relatedTickets: args.relatedTickets,
          location: args.location,
          sourceRefs: args.sourceRefs,
          order: args.order,
          phase: args.phase,
          citesRuling: args.citesRuling,
          clearCitesRulings: args.clearCitesRulings,
          addCitesRuling: args.addCitesRuling,
          resolutionKind: args.resolutionKind,
          duplicateOf: args.duplicateOf,
          disposition: args.disposition,
          dispositionReason: args.dispositionReason,
          dispositionRef: args.dispositionRef,
          priority: args.priority,
          waitingOn: args.waitingOn,
        },
        format,
        root,
      ),
    eff.root, boardLabelFor(pinnedRoot, args.node));
  });

  registerWriteTool(server, "storybloq_issue_meta_set", {
    description: "Set custom passthrough metadata on an issue. Core issue fields are protected.",
    inputSchema: {
      id: IssueRefSchema.describe("Issue ID (e.g. ISS-001, i-[canonical])"),
      path: z.string().describe("Use dot notation for nested values"),
      value: z.unknown().describe("JSON-compatible metadata value"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleIssueMetaSet(args.id, args.path, args.value, format, root),
  ));

  registerWriteTool(server, "storybloq_issue_append", {
    description: "Append a dated finding to an existing open issue. Same appendKey and request: no-op success; same key, other request: conflict.",
    inputSchema: {
      id: IssueRefSchema.describe("Issue ID (e.g. ISS-001, i-[canonical])"),
      finding: z.string().describe("At most 4,000 characters"),
      location: z.array(z.string()).optional().describe("At most 20"),
      appendKey: z.string().optional(),
      createdBy: z.string().optional(),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleIssueAppend(args.id, { finding: args.finding, location: args.location, appendKey: args.appendKey, createdBy: args.createdBy }, format, root),
  ));

  registerWriteTool(server, "storybloq_issue_meta_unset", {
    description: "Unset custom passthrough metadata on an issue. Core issue fields are protected.",
    inputSchema: {
      id: IssueRefSchema.describe("Issue ID (e.g. ISS-001, i-[canonical])"),
      path: z.string().describe("Use dot notation for nested values"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleIssueMetaUnset(args.id, args.path, format, root),
  ));

  // --- Note tools ---

  server.registerTool("storybloq_note_list", {
    description: "List notes",
    inputSchema: {
      status: z.enum(NOTE_STATUSES).optional(),
      tag: z.string().optional(),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) =>
    handleNoteList({ status: args.status, tag: args.tag }, ctx),
  ));

  server.registerTool("storybloq_note_get", {
    description: "Get a note by ID",
    inputSchema: {
      id: NoteIdSchema.describe("e.g. N-001 or n-[canonical]"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleNoteGet(args.id, ctx)));

  registerWriteTool(server, "storybloq_note_create", {
    description: "Create a new note. Concurrent creates get distinct sequential IDs.",
    inputSchema: {
      content: z.string(),
      title: z.string().optional(),
      tags: z.array(z.string()).optional(),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleNoteCreate(
      {
        content: args.content,
        title: args.title ?? null,
        tags: args.tags ?? [],
      },
      format,
      root,
    ),
  ));

  registerWriteTool(server, "storybloq_note_update", {
    description: "Update an existing note. Content replaces unless mode is append",
    inputSchema: {
      id: NoteIdSchema.describe("e.g. N-001 or n-[canonical]"),
      content: z.string().optional(),
      mode: z.enum(["replace", "append"]).optional().describe("append adds after a blank line"),
      confirmReplace: z.boolean().optional().describe("Needed to shrink a 1000+ char note below 20%"),
      title: z.string().nullable().optional().describe("null to clear"),
      tags: z.array(z.string()).optional().describe("Replaces existing"),
      status: z.enum(NOTE_STATUSES).optional(),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleNoteUpdate(
      args.id,
      {
        content: args.content,
        title: args.title,
        tags: args.tags,
        clearTags: args.tags !== undefined && args.tags.length === 0,
        status: args.status,
        mode: args.mode,
        confirmReplace: args.confirmReplace,
      },
      format,
      root,
    ),
  ));

  // --- Arrangement tools ---
  registerWriteTool(server, "storybloq_arrangement_coordinate", {
    description: "Persist pen-observed duet state. Requires current session/revision; only the bound pen may write. Event resolve: report plus review, one write. Receipt evidence is attributed, not authentication.",
    inputSchema: { operation: DuetOperationSchema },
  }, async (args) => ({ ...await runMcpWriteTool(pinnedRoot, (root, format) => handleDuetCoordinate(args.operation, format, root)) }));
  // No storybloq_arrangement_list (amendment A3): storybloq_status's
  // activeArrangements summary covers MCP-side discovery. CLI `arrangement
  // list` stays for scripting.

  server.registerTool("storybloq_arrangement_get", {
    description: "Get a duet/wave arrangement by ID",
    inputSchema: {
      id: ArrangementIdSchema.describe("e.g. a-[canonical]"),
      format: z.enum(["md", "json"]).optional().describe("JSON includes the full coordination runtime; Markdown is bounded"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleArrangementGet(args.id, ctx), undefined, args.format ?? "md"));

  registerWriteTool(server, "storybloq_arrangement_create", {
    description: "Create a new arrangement (duet/wave party charter). Authentication is out of scope: identityAnchor is a name to match, not a credential -- it must be the client task id (CLAUDE_CODE_SESSION_ID / CODEX_THREAD_ID), never a display name.",
    inputSchema: {
      bounds: z.array(z.string()).min(1).describe("Ticket/issue refs, display-form or canonical"),
      parties: z
        .array(ArrangementPartyCreateSchema)
        .min(2)
        .describe("Exactly one pen and one worker party"),
      onIrreversibleWork: z.enum(["hold", "escalate"]),
      onReversibleWork: z.enum(["hold", "escalate", "proceed"]).optional(),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleArrangementCreate(
      {
        bounds: args.bounds,
        parties: args.parties as ArrangementParty[],
        onIrreversibleWork: args.onIrreversibleWork,
        onReversibleWork: args.onReversibleWork,
      },
      format,
      root,
    ),
  ));

  registerWriteTool(server, "storybloq_arrangement_update", {
    description: "Update an arrangement's lifecycle (active/suspended/closed)",
    inputSchema: {
      id: ArrangementIdSchema.describe("e.g. a-[canonical]"),
      lifecycle: z.enum(ARRANGEMENT_LIFECYCLE),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleArrangementUpdate(args.id, { lifecycle: args.lifecycle }, format, root),
  ));

  // ISS-1290: owner-authorized succession. Markdown only, like every write tool.
  registerWriteTool(server, "storybloq_arrangement_rebind", {
    description: "Rebind one party of an arrangement into a successor: owner-authorized succession, the original is closed with continuedBy. An attributed claim, not authentication; liveness is machine-local. The new pen runs start on the successor and proves the return route before dispatch.",
    inputSchema: {
      id: ArrangementIdSchema.describe("e.g. a-[canonical]"),
      role: z.enum(["pen", "worker"]).describe("Which party to replace"),
      to: z.string().describe("The new task's client task id"),
      client: z.enum(["claude", "codex"]).optional().describe("The new task's client (default: the replaced party's client)"),
      evidence: z.string().min(1).max(4000).describe("Who authorized the succession and why (recorded verbatim)"),
      clientTaskId: z.string().optional().describe("Caller's client task id (recorded as recordedBy)"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleArrangementRebind(args.id, { role: args.role, to: args.to, client: args.client, evidence: args.evidence, clientTaskId: args.clientTaskId }, format, root),
  ));

  // --- Ruling tools (T-476) ---

  server.registerTool("storybloq_ruling_get", {
    description: "Get an owner ruling by ID, with its current chain status.",
    inputSchema: {
      id: RulingIdSchema.describe("e.g. r-[canonical]"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleRulingGetWithLedger(args.id, ctx)));

  // Unlike arrangement/gate-ack (terminal-only consumers, so no MCP list), a
  // ruling list has a genuine agent consumer. T-567: the comparison moved
  // here, out of the tool payload; the selection cue stays in it.
  server.registerTool("storybloq_ruling_list", {
    description:
      "List owner rulings, optionally filtered by scope tag or superseded/current status. Finding rulings by tag " +
      "while enriching a spec is an MCP-client operation, not a terminal one.",
    inputSchema: {
      // Codex round-2 finding 5: no max here -- RulingSchema.scopeTags and
      // storybloq_ruling_create both accept any length, so a cap on the
      // list-filter side alone could make a legitimately created tag
      // unfilterable through this tool.
      scopeTag: z.string().optional(),
      superseded: z.boolean().optional().describe("true = only superseded rulings, false = only current rulings, omit for all"),
      status: z.enum(RULING_LIST_FILTERS as unknown as [RulingListFilter, ...RulingListFilter[]]).optional().describe(
        "Lifecycle filter: `accepted` includes spent and expired rulings; `current` is what binds now; " +
          "`superseded` is its own bucket. Omitting the filter hides spent and expired; `spent`, `expired` or `all` shows them",
      ),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleRulingList({ scopeTag: args.scopeTag, superseded: args.superseded, status: args.status }, ctx)));

  server.registerTool("storybloq_ruling_current", {
    description: "What binds now: chain heads by scope tag",
    inputSchema: { scope: z.string().optional() },
  }, async (args) => ({ ...(await runMcpReadTool(pinnedRoot, (ctx) => handleRulingCurrent(args.scope, ctx))) }));

  // T-567: the relation to overlapping binding rulings; at most one.
  const rulingExtends = z.array(RulingIdSchema).optional().describe("Local rulings this adds to");
  const rulingUnrelated = z.boolean().optional().describe("true: the overlapping rulings are unrelated");
  const rulingSupersedes = RulingIdSchema.optional().describe("Local ruling this replaces");

  // ISS-1436: the checkpoint state a ruling answers, as checkpoint list shows it.
  const rulingAnswerState = {
    generation: z.number().int(),
    revision: z.number().int(),
    digest: z.string().min(1).max(128),
    artifactRef: z.string().min(1).max(4096).optional(),
  };
  registerWriteTool(server, "storybloq_ruling_create", {
    description:
      "Record a new owner ruling: a verbatim, attributed decision quote. Attribution is a CLAIM asserted by the " +
      "recorder, not verified by storybloq -- it makes attribution checkable, it does not replace the second key.",
    inputSchema: {
      text: z.string().min(1).describe("Verbatim ruling text, recorded exactly as given"),
      attribution: z.enum(RULING_ATTRIBUTIONS),
      date: z.string().min(1).describe("Date the ruling was made (YYYY-MM-DD)"),
      scopeTags: z.array(z.string()).optional().describe("Free-form tags for filtering, e.g. duet-mode, N-108"),
      cites: z.array(z.union([z.string(), z.object({ ref: TicketRefSchema, kind: z.literal("checkpoint-answer"), ...rulingAnswerState })])).optional().describe(
        "Ticket or issue refs this ruling binds. Adds the new ruling id to each item's citesRulings, which is how " +
        "the ruling reaches an agent working the item. Unions with existing citations; never replaces them. An " +
        "unresolvable ref refuses the whole create. A checkpoint-answer entry also answers that checkpoint. " +
        "On an orchestrator, node:ref is checked and the reply gives the command that cites it on the node " +
        "(never written here); .:ref is the root's own item.",
      ),
      answers: z.object({ id: TicketRefSchema, ...rulingAnswerState }).optional().describe("Checkpoint this ruling answers, resolved in the same write"),
      clientTaskId: z.string().max(128).optional().describe("Caller identity, if not inferable from the environment"),
      context: z.string().optional().describe("Narrative: the situation the decision answers; recorded beside the verbatim text, never inside it"),
      alternatives: z.string().optional().describe("Narrative: what else was considered"),
      consequences: z.string().optional().describe("Narrative: what follows"),
      reconsiderWhen: z.string().optional().describe("Narrative: when to revisit"),
      asQuestion: z.boolean().optional().describe("false records question-shaped text"),
      supersedes: rulingSupersedes,
      extends: rulingExtends,
      unrelated: rulingUnrelated,
      node: nodeParam,
    },
  }, (args) => {
    // ISS-1429 commit 4: an explicit single-board write on a node, under allowNodeWrites.
    const eff = resolveEffectiveRootForWrite(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpWriteTool(pinnedRoot, (root, format) =>
    handleRulingCreate(
      {
        text: args.text,
        attribution: args.attribution,
        date: args.date,
        scopeTags: args.scopeTags ?? [],
        ...rulingCitesArgs(args.cites),
        ...(args.answers ? { answers: args.answers } : {}),
        clientTaskId: args.clientTaskId,
        context: args.context,
        alternatives: args.alternatives,
        consequences: args.consequences,
        reconsiderWhen: args.reconsiderWhen,
        asQuestion: args.asQuestion,
        supersedes: args.supersedes,
        extends: args.extends,
        unrelated: args.unrelated,
      },
      format,
      root,
    ),
    eff.root, boardLabelFor(pinnedRoot, args.node));
  });

  registerWriteTool(server, "storybloq_ruling_supersede", {
    description:
      "Supersede an existing ruling. Pass `with` to link an existing ruling as successor, or " +
      "text/attribution/date to create one. Refuses outright while any ruling " +
      "in the project is unreadable (fail-closed: a chain edit is never attempted against an unverifiable graph).",
    inputSchema: {
      id: RulingIdSchema.describe("The ruling being superseded"),
      with: RulingIdSchema.optional().describe("An existing ruling to link as successor; omit to create-and-supersede"),
      text: z.string().min(1).optional().describe("Required with create-and-supersede (omit `with`)"),
      attribution: z.enum(RULING_ATTRIBUTIONS).optional(),
      date: z.string().min(1).optional(),
      scopeTags: z.array(z.string()).optional(),
      branch: z.boolean().optional().describe("Knowingly record a second successor (a branch: no single ruling is current until resolved); omit to refuse a branch"),
      clientTaskId: z.string().max(128).optional().describe("Caller identity, if not inferable from the environment"),
      context: z.string().optional().describe("Narrative: the situation the decision answers; recorded beside the verbatim text, never inside it"),
      alternatives: z.string().optional().describe("Narrative: what else was considered"),
      consequences: z.string().optional().describe("Narrative: what follows"),
      reconsiderWhen: z.string().optional().describe("Narrative: when to revisit"),
      asQuestion: z.boolean().optional().describe("false records question-shaped text"),
      extends: rulingExtends,
      unrelated: rulingUnrelated,
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleRulingSupersede(
      args.id,
      {
        withId: args.with,
        text: args.text,
        attribution: args.attribution,
        date: args.date,
        scopeTags: args.scopeTags,
        branch: args.branch,
        clientTaskId: args.clientTaskId,
        context: args.context,
        alternatives: args.alternatives,
        consequences: args.consequences,
        reconsiderWhen: args.reconsiderWhen,
        asQuestion: args.asQuestion,
        extends: args.extends,
        unrelated: args.unrelated,
      },
      format,
      root,
    ),
  ));

  // T-522: the proposal lifecycle. A proposal binds nothing; accept records a
  // claim of authority; the revision is a digest of what was reviewed, not
  // proof of who approved.
  registerWriteTool(server, "storybloq_ruling_propose", {
    description:
      "Propose a ruling. A proposal binds nothing: no item cites it and no gate enforces it until `storybloq_ruling_accept` " +
      "records who ruled. Drafting a replacement revokes nothing: the ruling it proposes to supersede stays current. " +
      "Refuses a target that is dangling or not accepted.",
    inputSchema: {
      text: z.string().min(1).describe("Verbatim proposed text"),
      attribution: z.enum(RULING_ATTRIBUTIONS).describe("Claimed source of the proposal (a CLAIM, not verified)"),
      date: z.string().min(1).describe("Proposal date (YYYY-MM-DD)"),
      scopeTags: z.array(z.string()).optional(),
      proposesToSupersede: RulingIdSchema.optional().describe("Accepted ruling this would replace once accepted"),
      proposedFor: z.array(z.string()).optional().describe("Tickets or issues the proposal is for; they gain the citation at accept, never before"),
      clientTaskId: z.string().max(128).optional().describe("Caller identity, if not inferable from the environment"),
      context: z.string().optional().describe("Narrative: the situation the decision answers; recorded beside the verbatim text, never inside it"),
      alternatives: z.string().optional().describe("Narrative: what else was considered"),
      consequences: z.string().optional().describe("Narrative: what follows"),
      reconsiderWhen: z.string().optional().describe("Narrative: when to revisit"),
      asQuestion: z.boolean().optional().describe("false records question-shaped text"),
      extends: rulingExtends,
      unrelated: rulingUnrelated,
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleRulingPropose(
      {
        text: args.text,
        attribution: args.attribution,
        date: args.date,
        scopeTags: args.scopeTags ?? [],
        proposesToSupersede: args.proposesToSupersede,
        proposedFor: args.proposedFor,
        clientTaskId: args.clientTaskId,
        context: args.context,
        alternatives: args.alternatives,
        consequences: args.consequences,
        reconsiderWhen: args.reconsiderWhen,
        asQuestion: args.asQuestion,
        extends: args.extends,
        unrelated: args.unrelated,
      },
      format,
      root,
    ),
  ));

  registerWriteTool(server, "storybloq_ruling_accept", {
    description:
      "Accept a proposed ruling: records a claim of authority and adds the citation to every item it was proposed for, " +
      "in one transaction. `revision` is the payloadDigest of what was reviewed (from storybloq_ruling_get), not proof of " +
      "who approved; a change to the digest-covered payload (text, attribution, scope tags, targets) is refused, narrative edits do not " +
      "invalidate the revision. A repeat after completion is a no-op only on valid local acceptance state.",
    inputSchema: {
      id: RulingIdSchema.describe("The proposed ruling"),
      revision: z.string().min(1).describe("payloadDigest of the proposal as reviewed"),
      attribution: z.enum(RULING_ATTRIBUTIONS).describe("Claimed source of the acceptance"),
      date: z.string().min(1).describe("Acceptance date (YYYY-MM-DD)"),
      branch: z.boolean().optional().describe("Knowingly accept a second successor for the proposal's target (a branch)"),
      clientTaskId: z.string().max(128).optional().describe("Caller identity, if not inferable from the environment"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleRulingAccept(
      args.id,
      { revision: args.revision, attribution: args.attribution, date: args.date, branch: args.branch, clientTaskId: args.clientTaskId },
      format,
      root,
    ),
  ));

  registerWriteTool(server, "storybloq_ruling_withdraw", {
    description: "Withdraw a proposed ruling. Proposed records only: an accepted ruling is superseded, never withdrawn.",
    inputSchema: {
      id: RulingIdSchema.describe("The proposed ruling"),
      reason: z.string().optional().describe("Why it is withdrawn, recorded on the record"),
      clientTaskId: z.string().max(128).optional().describe("Caller identity, if not inferable from the environment"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleRulingWithdraw(args.id, { reason: args.reason, clientTaskId: args.clientTaskId }, format, root),
  ));

  registerWriteTool(server, "storybloq_ruling_complete", {
    description: "Record an accepted ruling as spent; it stays accepted but no longer binds",
    inputSchema: {
      id: RulingIdSchema.describe("The accepted ruling"),
      reason: z.string().min(1).describe("What ended it"),
      clientTaskId: z.string().max(128).optional().describe("Caller identity, if not inferable from the environment"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleRulingComplete(args.id, { reason: args.reason, clientTaskId: args.clientTaskId }, format, root),
  ));

  registerWriteTool(server, "storybloq_ruling_expire", {
    description: "Record an accepted ruling as expired, dated today or date",
    inputSchema: {
      id: RulingIdSchema.describe("The accepted ruling"),
      reason: z.string().min(1).describe("Why it expired"),
      date: z.string().optional().describe("YYYY-MM-DD, not in the future"),
      clientTaskId: z.string().max(128).optional().describe("Caller identity, if not inferable from the environment"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleRulingExpire(args.id, { reason: args.reason, date: args.date, clientTaskId: args.clientTaskId }, format, root),
  ));

  // --- Capability inventory tools (T-523) ---
  // All six leaves reach MCP, `list` included. The ruling that kept
  // arrangement and gate-ack lists CLI-only rested on their consumer being a
  // human at a terminal; the inventory's consumer is the agent deciding
  // whether a task is already built.
  // Descriptions here are trimmed to the contract a caller cannot infer from
  // the name: the bound on match, the computed status on list, the HEAD stamp
  // on add, the untouched checkpoint on update, the stamp refusal on check.
  // The rest is in `storybloq capability --help` and the entries themselves.

  server.registerTool("storybloq_capability_match", {
    description:
      "Find capabilities a task may already be covered by, from its paths, title or phase. Call BEFORE planning " +
      "new work. Bounded to the inventory and says so: no match never means no implementation exists.",
    inputSchema: {
      paths: z.array(z.string()).optional().describe("Repo-relative paths the task touches"),
      title: z.string().optional().describe("Task title or one-line description"),
      phaseId: z.string().optional().describe("Phase whose items' capabilities to include"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) =>
    handleCapabilityMatch({ paths: args.paths, title: args.title, phaseId: args.phaseId }, ctx)));

  server.registerTool("storybloq_capability_list", {
    description:
      "List the inventory with each entry's EFFECTIVE status: the stored flag folded with a freshness check " +
      "against HEAD, so an entry whose files moved reads as review on sight. skipCheck skips the freshness half " +
      "only (structural findings still count) and says so. digest: the review names only, bounded.",
    inputSchema: {
      status: z.enum(CAPABILITY_STATUSES).optional().describe("Filter by effective status"),
      skipCheck: z.boolean().optional().describe("Skip the freshness check"),
      digest: z.boolean().optional().describe("Bounded review-names payload"),
      full: z.boolean().optional().describe("The unbounded form, the default"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) =>
    handleCapabilityList({ status: args.status, skipCheck: args.skipCheck, digest: args.digest, full: args.full }, ctx)));

  server.registerTool("storybloq_capability_get", {
    description: "Get one capability: contract, entry points, surfaces, the rulings and items behind it, and its findings.",
    inputSchema: {
      id: z.string().describe("Capability ID (cap-<slug>)"),
      skipCheck: z.boolean().optional().describe("Skip the freshness check"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) =>
    handleCapabilityGet(args.id, { skipCheck: args.skipCheck }, ctx)));

  registerWriteTool(server, "storybloq_capability_add", {
    description:
      "Add a capability. Stamps the checkpoint at HEAD, recording that you have READ the entry points: add the " +
      "entry when the reading is done, not when the ticket is filed.",
    inputSchema: {
      id: z.string().describe("cap-<slug>"),
      name: z.string().min(1).describe("Short human name"),
      summary: z.string().min(1).describe("One or two sentences: what this can do"),
      entryPoints: z.array(z.string()).min(1).describe("Repo-relative files or directories where it lives"),
      contract: z.string().min(1).describe("What it guarantees, in the terms a caller needs"),
      example: z.string().optional().describe("One concrete invocation or call site"),
      cli: z.array(z.string()).optional().describe("CLI command names"),
      mcp: z.array(z.string()).optional().describe("MCP tool names"),
      app: z.array(z.string()).optional().describe("Mac app surfaces"),
      files: z.array(z.string()).optional().describe("Tracked files that are themselves the surface"),
      rulings: z.array(z.string()).optional().describe("Ruling IDs that decided this"),
      items: z.array(z.string()).optional().describe("Ticket or issue IDs that built this"),
      terms: z.array(z.string()).optional().describe("Glossary term IDs"),
      status: z.enum(CAPABILITY_STATUSES).optional().describe("Stored flag (default: current)"),
      skipCheck: z.boolean().optional().describe("Accept cli/mcp names the reference lacks"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleCapabilityAdd(args, format, root)));

  registerWriteTool(server, "storybloq_capability_update", {
    description:
      "Edit a capability. Supplied lists REPLACE the stored ones; omitted fields are left alone. Never touches " +
      "the checkpoint, so an edit cannot clear a freshness finding: use storybloq_capability_check with stamp.",
    inputSchema: {
      id: z.string().describe("Capability ID"),
      name: z.string().min(1).optional(),
      summary: z.string().min(1).optional(),
      entryPoints: z.array(z.string()).min(1).optional().describe("Replaces the stored entry points"),
      contract: z.string().min(1).optional(),
      example: z.string().optional(),
      cli: z.array(z.string()).optional(),
      mcp: z.array(z.string()).optional(),
      app: z.array(z.string()).optional(),
      files: z.array(z.string()).optional(),
      rulings: z.array(z.string()).optional(),
      items: z.array(z.string()).optional(),
      terms: z.array(z.string()).optional(),
      status: z.enum(CAPABILITY_STATUSES).optional(),
      skipCheck: z.boolean().optional().describe("Accept cli/mcp names the reference lacks"),
      clear: z.array(z.string()).optional().describe("Optional fields to remove: example"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleCapabilityUpdate(args, format, root)));

  server.registerTool("storybloq_capability_check", {
    description:
      "Check every capability against HEAD. stamp/stampAll re-records the checkpoint after re-reading an entry; " +
      "refused for a STRUCTURAL finding, which a new sha would hide rather than fix, and for one the check could " +
      "not finish.",
    inputSchema: {
      stamp: z.array(z.string()).optional().describe("Capability IDs to re-stamp after re-reading them"),
      stampAll: z.boolean().optional().describe("Re-stamp every entry whose only findings are freshness findings"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) =>
    handleCapabilityCheck({ stamp: args.stamp, stampAll: args.stampAll }, "md", ctx.root, ctx)));

  // --- Decisions projection (T-528) ---
  // The one MCP surface that writes the projection. `storybloq_status` stays
  // read-only: a read tool that wrote would put a write into every /story load.
  registerWriteTool(server, "storybloq_projection_write", {
    description:
      "Regenerate .story/cache/decisions-projection.json, the file the Mac app reads, with a full freshness " +
      "check. The CLI status and ruling, capability and term CLI writes refresh it structurally; the status tool does not.",
  }, () => runMcpWriteTool(pinnedRoot, (root, format) => handleProjectionWrite(format, root)));

  // --- Context brief (T-526) ---
  // Read-only. `brief --rebase` writes session state and stays CLI-only.
  server.registerTool("storybloq_context_brief", {
    description:
      "The context brief for a ticket or issue: its binding rulings, suggested rulings with the reason each was " +
      "suggested, capabilities, terms, lessons, and a disclosure of what discovery could not see. Suggestions bind " +
      "nothing; only a ruling the item cites binds.",
    inputSchema: {
      id: z.string().min(1).describe("Ticket or issue ID"),
      budget: z.number().int().min(BRIEF_BUDGET_MIN).max(BRIEF_BUDGET_MAX).optional().describe("Byte budget for the rendered brief (default 16000)"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleBrief(args.id, { budget: args.budget }, ctx)));

  // --- Glossary tools (T-524) ---
  // Five leaves, not six: `term remove` stays CLI-only, the same ruling that
  // keeps every destructive catalog operation off MCP.
  // Descriptions carry only what a caller cannot infer from the name: that a
  // match is advisory, that list has a bound, that one word belongs to one
  // entry, and that supplied lists replace.

  server.registerTool("storybloq_term_match", {
    description:
      "Which glossary terms appear in a title and description. Whole-word and case-insensitive. ADVISORY: a match " +
      "suggests the canonical term and its distinction, and renames, rewrites or refuses nothing.",
    inputSchema: {
      text: z.string().min(1).describe("The text to search, normally an item's title and description"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleTermMatch(args.text, ctx)));

  server.registerTool("storybloq_term_list", {
    description:
      "List the glossary. digest is the bounded form: names only, every name at or under the cap and core-only " +
      "above it, with counts for what was left out.",
    inputSchema: {
      core: z.boolean().optional().describe("Only entries marked core"),
      thin: z.boolean().optional().describe("Only entries missing a distinction or a capability link"),
      digest: z.boolean().optional().describe("Bounded names-only payload"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleTermList({ core: args.core, thin: args.thin, digest: args.digest }, ctx)));

  server.registerTool("storybloq_term_get", {
    description: "Get one term: its definition, the distinction that matters, and the capabilities and rulings behind it.",
    inputSchema: {
      id: z.string().describe("Term ID (term-<slug>)"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleTermGet(args.id, ctx)));

  registerWriteTool(server, "storybloq_term_add", {
    description:
      "Add a term. One word belongs to one entry, so a term or alias another entry already owns is refused naming " +
      "that entry.",
    inputSchema: {
      id: z.string().describe("term-<slug>"),
      term: z.string().min(1).describe("The canonical term"),
      definition: z.string().min(1).describe("One sentence: what it means here"),
      distinction: z.string().optional().describe("One sentence: what it is NOT, or what it differs from"),
      aliases: z.array(z.string()).optional().describe("Other names for it"),
      capabilities: z.array(z.string()).optional().describe("Capability IDs it belongs to"),
      rulings: z.array(z.string()).optional().describe("Ruling IDs that settled it"),
      core: z.boolean().optional().describe("Eligible for the digest when the glossary is over its cap"),
      addedBy: z.string().optional().describe("Who filed it"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleTermAdd(args, format, root)));

  registerWriteTool(server, "storybloq_term_update", {
    description: "Edit a term. Supplied lists REPLACE the stored ones.",
    inputSchema: {
      id: z.string().describe("Term ID"),
      term: z.string().min(1).optional(),
      definition: z.string().min(1).optional(),
      distinction: z.string().optional(),
      aliases: z.array(z.string()).optional().describe("Replaces the stored aliases"),
      capabilities: z.array(z.string()).optional(),
      rulings: z.array(z.string()).optional(),
      core: z.boolean().optional(),
      addedBy: z.string().optional(),
      clear: z.array(z.string()).optional().describe("Optional fields to remove: distinction, addedBy"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleTermUpdate(args, format, root)));

  // --- Gate-ack tools (T-474) ---
  // No storybloq_gate_ack_list, same ruling and reasoning as T-473's
  // arrangement list: list-shaped tools stay CLI-only.

  server.registerTool("storybloq_gate_ack_get", {
    description: "Get a duet-mode gate-ack record by ID",
    inputSchema: {
      id: GateAckIdSchema.describe("e.g. g-[canonical]"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleGateAckGet(args.id, ctx)));

  registerWriteTool(server, "storybloq_gate_ack_create", {
    description:
      "Create a gate-ack: a pinned acceptance record for a duet-mode arrangement's declared gate (plan-ack or " +
      "pre-commit-ack). Exactly one of planFile or fromStaged is required to compute the pin. ackRole is derived " +
      "from the arrangement's own gate declaration, never freely chosen.",
    inputSchema: {
      arrangement: ArrangementIdSchema.describe("e.g. a-[canonical]"),
      gate: z.string().min(1).max(128).describe("Gate name declared on the arrangement (e.g. plan-ack, pre-commit-ack)"),
      ticket: z.union([TicketRefSchema, IssueRefSchema]).describe("Ticket or issue ref this ack applies to, display-form or canonical (ISS-1049)"),
      planFile: z.string().optional().describe("Path to plan.md -- computes a plan-hash pin"),
      fromStaged: z.boolean().optional().describe("Compute a tree-digest pin from the currently staged index"),
      codexSessionId: z.string().max(128).optional().describe("Independent-review session id, if any (acceptance 7)"),
      verdict: z.string().max(32).optional().describe("Independent-review verdict, if any (acceptance 7)"),
      rounds: z.number().int().nonnegative().optional().describe("Independent-review round count, if any (acceptance 7)"),
      deltas: z
        .string()
        .max(4096)
        .optional()
        .describe(
          "Ratify-with-deltas text. For pre-commit-ack, restricted BY CONVENTION to non-mutating caveats -- never " +
            "a condition requiring the staged content to differ, since by the time this ack is checked the commit " +
            "it applies to has already been made.",
        ),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleGateAckCreate(
      {
        arrangement: args.arrangement,
        gate: args.gate,
        ticket: args.ticket,
        // ISS-1489: confined to the project on the MCP path.
        planFile: args.planFile === undefined ? undefined : confinePlanFile(args.planFile, root),
        fromStaged: args.fromStaged,
        codexSessionId: args.codexSessionId,
        verdict: args.verdict,
        rounds: args.rounds,
        deltas: args.deltas,
      },
      format,
      root,
    ),
  ));

  registerWriteTool(server, "storybloq_gate_ack_contest", {
    description: "Mark a gate-ack contested (record + surfaced flag only, T-474 acceptance 6 -- not a reopen workflow)",
    inputSchema: {
      id: GateAckIdSchema.describe("e.g. g-[canonical]"),
      reason: z.string().min(1).max(1024),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleGateAckContest(args.id, args.reason, format, root),
  ));

  // --- Owner checkpoint tools (T-537) ---
  // enable, resolve-conflict and list stay CLI-only: enable changes how git
  // merges the ledger, and conflicts are settled by the person merging.

  const checkpointContent = {
    kind: z.enum(["decision", "acceptance"]),
    question: z.string().max(4096).optional().describe("Required for a decision"),
    criteria: z.string().max(4096).optional().describe("Required for an acceptance"),
    evidenceRefs: z.array(z.string().max(1024)).max(64).optional(),
    // ISS-1436: on change, omitted keeps the value and null clears it.
    recommendation: z.string().min(1).max(4096).nullable().optional(),
    defaultOnSilence: z.string().min(1).max(4096).nullable().optional().describe("The response a by-default resolution records"),
    dueAt: z.string().max(64).nullable().optional().describe("ISO 8601 with offset (Z or +hh:mm)"),
  };
  const checkpointExpected = {
    id: TicketRefSchema,
    generation: z.number().int().describe("As ticket get shows it; a stale one is refused"),
    revision: z.number().int(),
    digest: z.string().min(1).max(128),
    actor: z.string().max(256).optional(),
  };

  registerWriteTool(server, "storybloq_checkpoint_create", {
    description: "Create an owner checkpoint ticket. Needs `checkpoint enable` first.",
    inputSchema: {
      title: z.string().min(1).max(500),
      owner: z.string().min(1).max(256),
      ...checkpointContent,
      phase: z.string().optional(),
      description: z.string().max(65536).optional(),
      blockedBy: z.array(TicketRefSchema).optional(),
      parentTicket: TicketRefSchema.optional(),
      actor: z.string().max(256).optional(),
      evidenceMode: z.enum(["immutable"]).optional().describe("Needs `checkpoint enable --immutable-evidence`"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleCheckpointCreate(args, format, root)));

  registerWriteTool(server, "storybloq_checkpoint_attach", {
    description: "Make an open, unclaimed ticket a checkpoint",
    inputSchema: {
      id: TicketRefSchema,
      owner: z.string().min(1).max(256),
      ...checkpointContent,
      actor: z.string().max(256).optional(),
      evidenceMode: z.enum(["immutable"]).optional().describe("Needs `checkpoint enable --immutable-evidence`"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleCheckpointAttach(args.id, args, format, root)));

  registerWriteTool(server, "storybloq_checkpoint_evidence", {
    description: "Add an evidence revision to an immutable checkpoint; voids its answer",
    inputSchema: { ...checkpointExpected, file: z.string().min(1).max(4096).describe("Evidence file inside the project, relative to its root") },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleCheckpointEvidence(args.id, args, format, root)));

  registerWriteTool(server, "storybloq_checkpoint_resolve", {
    description: "Answer a checkpoint. An acceptance needs artifactRef.",
    inputSchema: {
      ...checkpointExpected,
      response: z.string().min(1).max(65536).optional().describe("Required unless byDefault"),
      byDefault: z.boolean().optional().describe("Apply defaultOnSilence once dueAt is reached; no response"),
      artifactRef: z.string().max(1024).optional(),
      rulingAttribution: z.enum(RULING_ATTRIBUTIONS).optional().describe("Also record the response as a ruling, in one transaction"),
      rulingScopeTags: z.array(z.string()).optional(),
      clientTaskId: z.string().max(128).optional(),
      context: z.string().optional().describe("Ruling context; default: a decision's question"),
      asQuestion: z.boolean().optional(),
      supersedes: rulingSupersedes,
      extends: rulingExtends,
      unrelated: rulingUnrelated,
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleCheckpointResolve(args.id, args, format, root)));

  registerWriteTool(server, "storybloq_checkpoint_change", {
    description: "Change what a checkpoint asks; voids its answer",
    inputSchema: { ...checkpointExpected, ...checkpointContent },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleCheckpointChange(args.id, args, format, root)));

  registerWriteTool(server, "storybloq_checkpoint_reopen", {
    description: "Withdraw a checkpoint's answer",
    inputSchema: { ...checkpointExpected, reason: z.string().max(4096).optional() },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleCheckpointReopen(args.id, args, format, root)));

  registerWriteTool(server, "storybloq_checkpoint_retire", {
    description: "Retire a checkpoint, releasing dependents",
    inputSchema: { ...checkpointExpected, reason: z.string().min(1).max(4096) },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) => handleCheckpointRetire(args.id, args, format, root)));

  // --- Earmark tools (T-475) ---
  // No storybloq_earmark_list -- earmarks are a field on tickets/issues, not
  // a standalone ledger entity; discovery is via `ticket get`/`issue get`.

  server.registerTool("storybloq_earmark_get", {
    description: "Get the pick-exclusion earmark (if any) on a ticket or issue",
    inputSchema: {
      ref: z.union([TicketRefSchema, IssueRefSchema]).describe("Ticket or issue ref, display-form or canonical"),
      node: nodeParam,
    },
  }, (args) => {
    const eff = resolveEffectiveRoot(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpReadTool(pinnedRoot, (ctx) => handleEarmarkGet(args.ref, ctx), eff.root);
  });

  registerWriteTool(server, "storybloq_earmark_reserve", {
    description:
      "Reserve a ticket or issue for a duet-mode role, pending pickup. Fails as a CAS conflict if already earmarked " +
      "to someone/something else. --arrangement is required only when more than one active arrangement covers the item.",
    inputSchema: {
      ref: z.union([TicketRefSchema, IssueRefSchema]).describe("Ticket or issue ref, display-form or canonical"),
      role: z.enum(EARMARK_ROLES).describe("Role this reservation is held for"),
      arrangement: ArrangementIdSchema.optional().describe("Covering arrangement ID; required if ambiguous"),
      clientTaskId: z.string().max(128).optional().describe("Caller identity, if not inferable from the environment"),
      node: nodeParam,
    },
  }, async (args) => {
    const collision = await checkNodeCollision(pinnedRoot, args.node, args.ref, TICKET_ID_REGEX.test(args.ref) || TICKET_CANONICAL_ID_REGEX.test(args.ref));
    if (collision) return collision;
    // Earmark handlers need the ORCHESTRATOR root (arrangements always live
    // there, Q3) plus a separately-resolved item root -- unlike
    // ticket/issue writes, `root` here must stay `pinnedRoot`, never the
    // node's own directory. `resolveEffectiveRootForWrite` is still called
    // for its validation (allowNodeWrites permission + node resolvability);
    // its resolved `.root` is discarded. Codex round-1 finding: this check
    // runs UNLOCKED, so it is an optimistic fast-fail only, not the
    // authoritative decision -- `handleEarmarkReserve` re-checks the same
    // permission flag under the orchestrator lock (its `preValidate`
    // callback, `assertNodeWritePermissionUnderLock`) immediately before the
    // mutation, closing the window a config write could open between this
    // check and the lock being acquired.
    const eff = resolveEffectiveRootForWrite(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpWriteTool(pinnedRoot, (root, format) =>
      handleEarmarkReserve(
        { ref: args.ref, role: args.role, arrangement: args.arrangement, clientTaskId: args.clientTaskId },
        format,
        root,
        args.node,
      ),
    pinnedRoot, boardLabelFor(pinnedRoot, args.node));
  });

  registerWriteTool(server, "storybloq_earmark_assign", {
    description:
      "Assign a ticket or issue's earmark directly to a live session -- either a fresh placement or an explicit " +
      "reserved -> assigned conversion. The target session must be live and match an arrangement party holding " +
      "`role`. A reserved -> assigned conversion is authorized only for the reserver or the arrangement's pen party.",
    inputSchema: {
      ref: z.union([TicketRefSchema, IssueRefSchema]).describe("Ticket or issue ref, display-form or canonical"),
      to: z.string().min(1).describe("Target session selector (id or unambiguous prefix)"),
      role: z.enum(EARMARK_ROLES).describe("Role the target session must hold on the covering arrangement"),
      arrangement: ArrangementIdSchema.optional().describe("Covering arrangement ID; required if ambiguous"),
      clientTaskId: z.string().max(128).optional().describe("Caller identity, if not inferable from the environment"),
      node: nodeParam,
    },
  }, async (args) => {
    const collision = await checkNodeCollision(pinnedRoot, args.node, args.ref, TICKET_ID_REGEX.test(args.ref) || TICKET_CANONICAL_ID_REGEX.test(args.ref));
    if (collision) return collision;
    // Same orchestrator-root-required reasoning as storybloq_earmark_reserve above.
    const eff = resolveEffectiveRootForWrite(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpWriteTool(pinnedRoot, (root, format) =>
      handleEarmarkAssign(
        { ref: args.ref, to: args.to, role: args.role, arrangement: args.arrangement, clientTaskId: args.clientTaskId },
        format,
        root,
        args.node,
      ),
    pinnedRoot, boardLabelFor(pinnedRoot, args.node));
  });

  registerWriteTool(server, "storybloq_earmark_release", {
    description:
      "Release (clear) a ticket or issue's earmark. Authorized for the reserver, or the pen party of the earmark's " +
      "OWN authorizing arrangement (its stored arrangementId, not necessarily whatever arrangement covers the item " +
      "NOW -- codex round-2 fix: release removes a hold, so it doesn't need current bounds coverage the way " +
      "reserve/assign do). A no-op, not an error, when there is no earmark to clear.",
    inputSchema: {
      ref: z.union([TicketRefSchema, IssueRefSchema]).describe("Ticket or issue ref, display-form or canonical"),
      arrangement: ArrangementIdSchema.optional().describe("Sanity check only: must match the earmark's own authorizing arrangement ID if given"),
      clientTaskId: z.string().max(128).optional().describe("Caller identity, if not inferable from the environment"),
      node: nodeParam,
    },
  }, async (args) => {
    const collision = await checkNodeCollision(pinnedRoot, args.node, args.ref, TICKET_ID_REGEX.test(args.ref) || TICKET_CANONICAL_ID_REGEX.test(args.ref));
    if (collision) return collision;
    // Same orchestrator-root-required reasoning as storybloq_earmark_reserve above.
    const eff = resolveEffectiveRootForWrite(pinnedRoot, args.node);
    if ("content" in eff) return eff;
    return runMcpWriteTool(pinnedRoot, (root, format) =>
      handleEarmarkRelease({ ref: args.ref, arrangement: args.arrangement, clientTaskId: args.clientTaskId }, format, root, args.node),
    pinnedRoot, boardLabelFor(pinnedRoot, args.node));
  });

  // --- Write families (1.20 commit 0, ISS-1433/1435 plan v4.1 section 9) ---
  // One listed tool per group; each action runs the former tool's own strict
  // schema and handler. The former names stay registered and callable, and
  // are hidden from tools/list (tool-profile.ts). Registered after every
  // member, which familyInputShape requires.
  const writeMembers = registeredBoardWriteTools(server);
  const family = (name: string): WriteFamily => WRITE_FAMILIES.find((f) => f.name === name)!;
  const rulingWrite = family("storybloq_ruling_write");
  const earmarkWrite = family("storybloq_earmark_write");
  const checkpointWrite = family("storybloq_checkpoint_write");
  const capabilityWrite = family("storybloq_capability_write");
  const termWrite = family("storybloq_term_write");

  server.registerTool("storybloq_ruling_write", {
    description: familyDescription(rulingWrite, writeMembers),
    inputSchema: familyInputShape(rulingWrite, writeMembers),
  }, (args, extra) => dispatchWriteFamily(rulingWrite, writeMembers, args, extra) as Promise<CallToolResult>);

  server.registerTool("storybloq_earmark_write", {
    description: familyDescription(earmarkWrite, writeMembers),
    inputSchema: familyInputShape(earmarkWrite, writeMembers),
  }, (args, extra) => dispatchWriteFamily(earmarkWrite, writeMembers, args, extra) as Promise<CallToolResult>);

  server.registerTool("storybloq_checkpoint_write", {
    description: familyDescription(checkpointWrite, writeMembers),
    inputSchema: familyInputShape(checkpointWrite, writeMembers),
  }, (args, extra) => dispatchWriteFamily(checkpointWrite, writeMembers, args, extra) as Promise<CallToolResult>);

  server.registerTool("storybloq_capability_write", {
    description: familyDescription(capabilityWrite, writeMembers),
    inputSchema: familyInputShape(capabilityWrite, writeMembers),
  }, (args, extra) => dispatchWriteFamily(capabilityWrite, writeMembers, args, extra) as Promise<CallToolResult>);

  server.registerTool("storybloq_term_write", {
    description: familyDescription(termWrite, writeMembers),
    inputSchema: familyInputShape(termWrite, writeMembers),
  }, (args, extra) => dispatchWriteFamily(termWrite, writeMembers, args, extra) as Promise<CallToolResult>);

  // --- Lesson tools ---

  server.registerTool("storybloq_lesson_list", {
    description: "List lessons",
    inputSchema: {
      status: z.enum(LESSON_STATUSES).optional(),
      tag: z.string().optional(),
      source: z.enum(LESSON_SOURCES).optional(),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) =>
    handleLessonList({ status: args.status, tag: args.tag, source: args.source }, ctx),
  ));

  server.registerTool("storybloq_lesson_get", {
    description: "Get a lesson by ID",
    inputSchema: {
      id: LessonIdSchema.describe("e.g. L-001 or l-[canonical]"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleLessonGet(args.id, ctx)));

  server.registerTool("storybloq_lesson_digest", {
    description: "Compiled ranked digest of active lessons -- primary read interface for context loading. limit/select (T-320): limited one-line form; see `storybloq reference`.",
    inputSchema: {
      limit: z.number().int().nonnegative().optional().describe("Cap to top N by reinforcement"),
      select: z.array(z.string()).optional().describe("phase:<id>/component:<name>/item:<id> selectors"),
    },
  }, (args) => runMcpReadTool(pinnedRoot, (ctx) => handleLessonDigest(ctx, { limit: args.limit, select: args.select })));

  registerWriteTool(server, "storybloq_lesson_create", {
    description: "Create a new lesson. Concurrent creates get distinct sequential IDs.",
    inputSchema: {
      title: z.string(),
      content: z.string().describe("The actionable rule (1-3 sentences)"),
      context: z.string().describe("What happened that produced this lesson (evidence, ticket/issue refs)"),
      source: z.enum(LESSON_SOURCES),
      tags: z.array(z.string()).optional(),
      supersedes: LessonIdSchema.optional().describe("Lesson ID this supersedes (e.g. L-001 or l-[canonical])"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleLessonCreate(
      {
        title: args.title,
        content: args.content,
        context: args.context,
        source: args.source,
        tags: args.tags ?? [],
        supersedes: args.supersedes ?? null,
      },
      format,
      root,
    ),
  ));

  registerWriteTool(server, "storybloq_lesson_update", {
    description: "Update an existing lesson",
    inputSchema: {
      id: LessonIdSchema.describe("e.g. L-001 or l-[canonical]"),
      title: z.string().optional(),
      content: z.string().optional(),
      context: z.string().optional(),
      tags: z.array(z.string()).optional().describe("Replaces existing"),
      status: z.enum(LESSON_STATUSES).optional(),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleLessonUpdate(
      args.id,
      {
        title: args.title,
        content: args.content,
        context: args.context,
        tags: args.tags,
        clearTags: args.tags !== undefined && args.tags.length === 0,
        status: args.status,
      },
      format,
      root,
    ),
  ));

  registerWriteTool(server, "storybloq_lesson_reinforce", {
    description: "Reinforce a lesson -- increment reinforcement count and update lastValidated date",
    inputSchema: {
      id: LessonIdSchema.describe("e.g. L-001 or l-[canonical]"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleLessonReinforce(args.id, format, root),
  ));

  // --- Phase write tools ---

  registerWriteTool(server, "storybloq_phase_create", {
    description: "Create a new phase in the roadmap. Exactly one of after or atStart is required for positioning.",
    inputSchema: {
      id: z.string().describe("Lowercase alphanumeric with hyphens (e.g. 'my-phase')"),
      name: z.string().describe("Phase display name"),
      label: z.string().describe("e.g. 'PHASE 1'"),
      description: z.string(),
      summary: z.string().optional().describe("One-line summary for compact display"),
      after: z.string().optional().describe("Insert after this phase ID"),
      atStart: z.boolean().optional().describe("Insert at beginning of roadmap"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, (root, format) =>
    handlePhaseCreate(
      {
        id: args.id,
        name: args.name,
        label: args.label,
        description: args.description,
        summary: args.summary,
        after: args.after,
        atStart: args.atStart ?? false,
      },
      format,
      root,
    ),
  ));

  // No MCP delete tools for any entity -- deletion is destructive and stays CLI-only (human-gated).

  // --- Federation bootstrap ---

  registerWriteTool(server, "storybloq_node_init", {
    description: "Initialize .story/ in a federation child node from the orchestrator. Does not require allowNodeWrites.",
    inputSchema: {
      node: z.string().regex(NODE_NAME_REGEX).describe("Node name from orchestrator config"),
      type: z.string().optional().describe("e.g. npm, macapp, swift-spm"),
      language: z.string().optional(),
      force: z.boolean().optional().describe("Overwrite existing config if .story/ already exists"),
    },
  }, (args) => runMcpWriteTool(pinnedRoot, async () => {
    try {
      const config = readOrchestratorConfig(pinnedRoot);
      if (!config) {
        return { output: "Cannot read orchestrator config.", isError: true };
      }
      if (config.type !== "orchestrator") {
        return { output: "storybloq_node_init is only available on orchestrator projects.", isError: true };
      }
      const rawNodes = config.nodes;
      if (!rawNodes || typeof rawNodes !== "object" || Array.isArray(rawNodes) || !(args.node in (rawNodes as Record<string, unknown>))) {
        return { output: `Node "${args.node}" not found in orchestrator config.`, isError: true };
      }
      const nodeConf = (rawNodes as Record<string, Record<string, unknown>>)[args.node]!;
      const rawPath = typeof nodeConf.path === "string" ? nodeConf.path : "";
      if (!rawPath) {
        return { output: `Node "${args.node}" has no path configured.`, isError: true };
      }
      const resolved = resolveNodePath(rawPath, pinnedRoot);
      if (!resolved.resolved) {
        if (resolved.reason === "no .story/config.json found" && resolved.absolutePath) {
          const result = await initProject(resolved.absolutePath, {
            name: args.node,
            force: args.force,
            type: args.type ?? (typeof nodeConf.stack === "string" ? nodeConf.stack : undefined),
            language: args.language,
          });
          const link = await writeOrchestratorPointer(resolved.absolutePath, pinnedRoot);
          return { output: `Initialized .story/ in ${args.node} (${resolved.absolutePath}).\nCreated: ${result.created.join(", ")}${orchestratorLinkNote(link)}` };
        }
        return { output: `Cannot resolve node "${args.node}": ${resolved.reason}`, isError: true };
      }
      // Node already has .story/ -- init with force if requested
      if (!args.force) {
        return { output: `Node "${args.node}" already has .story/. Use force: true to reinitialize.`, isError: true };
      }
      const result = await initProject(resolved.absolutePath, {
        name: args.node,
        force: true,
        type: args.type ?? (typeof nodeConf.stack === "string" ? nodeConf.stack : undefined),
        language: args.language,
      });
      const relink = await writeOrchestratorPointer(resolved.absolutePath, pinnedRoot);
      return { output: `Reinitialized .story/ in ${args.node} (${resolved.absolutePath}).\nCreated: ${result.created.join(", ")}${orchestratorLinkNote(relink)}` };
    } catch (err) {
      return { output: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
    }
  }));

  // --- Node add ---

  registerWriteTool(server, "storybloq_node_add", {
    description: "Add a federation node to an orchestrator project's config. Absolute paths outside the orchestrator workspace are allowed.",
    inputSchema: {
      name: z.string().regex(NODE_NAME_REGEX).describe("Node name (lowercase alphanumeric, hyphens, underscores)"),
      path: z.string().min(1).describe("Path to node directory (absolute or ~/relative). Must exist."),
      stack: z.string().max(40).optional().describe("e.g. npm, swift-spm, cargo"),
      role: z.string().max(120).optional(),
      kind: z.string().max(32).optional().describe("e.g. library, service, app"),
      summary: z.string().max(200).optional().describe("One-line status summary"),
      dependsOn: z.array(z.string().regex(NODE_NAME_REGEX)).optional().describe("Node names; cycles rejected"),
      links: z.array(z.object({
        to: z.string().regex(NODE_NAME_REGEX),
        via: z.string().max(60).optional(),
      })).optional().describe("Runtime links to other nodes"),
    },
  }, async (args) => {
    const { handleNodeAdd } = await import("../cli/commands/node.js");
    return runMcpWriteTool(pinnedRoot, (root, format) =>
      handleNodeAdd(
        {
          name: args.name,
          path: args.path,
          stack: args.stack,
          role: args.role,
          kind: args.kind,
          summary: args.summary,
          dependsOn: args.dependsOn,
          links: args.links,
        },
        format,
        root,
      ),
    );
  });

  // --- Node list ---

  server.registerTool("storybloq_node_list", {
    description: "List configured federation nodes in an orchestrator project",
  }, () => runMcpReadTool(pinnedRoot, handleNodeList));

  // --- Node update ---

  registerWriteTool(server, "storybloq_node_update", {
    description: "Update a federation node's metadata. Shallow-merges provided fields, preserving health and passthrough fields.",
    inputSchema: {
      name: z.string().regex(NODE_NAME_REGEX).describe("Node name to update"),
      path: z.string().min(1).optional(),
      stack: z.string().max(40).optional(),
      role: z.string().max(120).optional(),
      kind: z.string().max(32).optional(),
      summary: z.string().max(200).optional(),
      dependsOn: z.array(z.string().regex(NODE_NAME_REGEX)).optional().describe("Replaces the list; cycles rejected"),
      clearDependsOn: z.boolean().optional(),
      links: z.array(z.object({
        to: z.string().regex(NODE_NAME_REGEX),
        via: z.string().max(60).optional(),
      })).optional().describe("Replace runtime links"),
      clearLinks: z.boolean().optional(),
    },
  }, async (args) => {
    const { handleNodeUpdate } = await import("../cli/commands/node.js");
    return runMcpWriteTool(pinnedRoot, (root, format) =>
      handleNodeUpdate(
        args.name,
        {
          path: args.path,
          stack: args.stack,
          role: args.role,
          kind: args.kind,
          summary: args.summary,
          dependsOn: args.dependsOn,
          clearDependsOn: args.clearDependsOn,
          links: args.links,
          clearLinks: args.clearLinks,
        },
        format,
        root,
      ),
    );
  });

  // --- Selftest ---

  server.registerTool("storybloq_selftest", {
    description: "Integration smoke test -- creates, updates, and deletes test entities",
  }, () => runMcpWriteTool(pinnedRoot, (root, format) =>
    handleSelftest(root, format),
  ));

  // --- Session report ---

  server.registerTool("storybloq_session_report", {
    description: "Generate a structured analysis of an autonomous session -- works even if project state is corrupted",
    inputSchema: {
      sessionId: z.string().uuid(),
    },
  }, async (args) => {
    try {
      const result = await handleSessionReport(args.sessionId, pinnedRoot);
      // ISS-906: session_report builds its own lookup-failure texts (ISS-897's
      // per-shape framing), so the staleness note is appended here at the MCP
      // boundary. The CLI path through handleSessionReport stays untouched.
      // invalid_input is excluded: a malformed UUID is caller error, not skew.
      const lookupFailed =
        result.isError === true &&
        (result.errorCode === "not_found" ||
          result.errorCode === "version_mismatch" ||
          result.errorCode === "project_corrupt" ||
          result.errorCode === "io_error");
      return {
        content: [{ type: "text" as const, text: lookupFailed ? withStalenessNote(result.output) : result.output }],
        isError: result.isError ?? false,
      };
    } catch (err) {
      return {
        content: [{ type: "text" as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
        isError: true,
      };
    }
  });

  // --- Subprocess registry (T-261) ---

  server.registerTool("storybloq_register_subprocess", {
    description: "Register a running subprocess so monitors can distinguish slow builds from hung agents. Writes a per-PID file under the session's telemetry dir.",
    inputSchema: {
      pid: z.number().int().positive(),
      cmd: z.string().describe("Sanitized to executable basename"),
      category: z.enum(SUBPROCESS_CATEGORIES),
      sessionId: z.string().uuid(),
    },
  }, (args) => {
    try {
      const sDir = sessionDir(pinnedRoot, args.sessionId);
      // ISS-556: resilient read -- subprocess registration must not be wedged
      // by historical lensReviewHistory disposition corruption.
      const session = readSessionResilient(sDir);
      if (!session) return { content: [{ type: "text" as const, text: withStalenessNote("Error: session not found or corrupt") }], isError: true };
      if (session.status !== "active") return { content: [{ type: "text" as const, text: `Error: session status is "${session.status}", not "active"` }], isError: true };
      if (isLeaseExpired(session)) return { content: [{ type: "text" as const, text: "Error: session lease has expired" }], isError: true };
      if (session.state === "SESSION_END") return { content: [{ type: "text" as const, text: "Error: session is in terminal SESSION_END state" }], isError: true };

      const stage = session.state ?? "unknown";
      registerSubprocess(sDir, {
        pid: args.pid,
        cmd: sanitizeCmd(args.cmd),
        category: args.category,
        startedAt: new Date().toISOString(),
        stage,
      });
      return { content: [{ type: "text" as const, text: `Registered subprocess ${args.pid} (${args.category}) for session ${args.sessionId}` }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error registering subprocess: ${msg}` }], isError: true };
    }
  });

  server.registerTool("storybloq_unregister_subprocess", {
    description: "Unregister a subprocess after it completes. Idempotent; works even on expired/terminal sessions.",
    inputSchema: {
      pid: z.number().int().positive(),
      sessionId: z.string().uuid(),
    },
  }, (args) => {
    try {
      const sDir = sessionDir(pinnedRoot, args.sessionId);
      // ISS-556: resilient read -- cleanup must work even when the session's
      // lensReviewHistory has historical disposition corruption.
      const session = readSessionResilient(sDir);
      if (!session) return { content: [{ type: "text" as const, text: withStalenessNote("Error: session not found or corrupt") }], isError: true };

      unregisterSubprocess(sDir, args.pid);
      return { content: [{ type: "text" as const, text: `Unregistered subprocess ${args.pid} from session ${args.sessionId}` }] };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `Error unregistering subprocess: ${msg}` }], isError: true };
    }
  });

  // --- Autonomous guide ---

  server.registerTool("storybloq_autonomous_guide", {
    description: "Autonomous session orchestrator. Call at every decision point during autonomous mode.",
    inputSchema: {
      sessionId: z.string().uuid().nullable().describe("null for start action"),
      action: z.enum(["start", "report", "resume", "pre_compact", "cancel"]),
      clientTaskId: z.string().min(1).max(128).regex(CLIENT_TASK_ID_PATTERN).optional()
        .describe("Codex passes CODEX_THREAD_ID; Claude is auto-detected."),
      takeover: z.boolean().optional()
        .describe("Resume only: recover a COMPACT session whose recorded owner task is confirmed gone."),
      // T-450 step 7b: the SAME schema the direct guide path validates with, so
      // the two boundaries cannot disagree about what a confirmation is.
      ownerGoneCandidateTakeover: OwnerGoneCandidateTakeoverSchema.optional()
        .describe("Resume only, with takeover: true. Confirmed owner-gone picture for a LIVE non-COMPACT session -- the session revision the confirmation was shown against, plus that picture's evidence fingerprint."),
      // T-450 step 8: the cancel door's own schema, for the reason given where
      // it is declared -- the two doors share a shape today but not a contract.
      ownerGoneCandidateCancel: OwnerGoneCandidateCancelSchema.optional()
        .describe("Cancel only, and requires an explicit sessionId. Confirmed owner-gone picture: END the session rather than adopt it -- the session revision the confirmation was shown against, plus that picture's evidence fingerprint."),
      mode: z.enum(["auto", "review", "plan", "guided"]).optional().describe("Start action only. auto=full autonomous, review=code review only, plan=plan+review, guided=single ticket"),
      reviewEffort: z.enum(["off", "light", "standard", "thorough"]).optional().describe("Start action only. Default: mapped per item from type and risk. Per-item reviewEffort metadata still wins; explicit project stage knobs always win."),
      ticketId: z.string().optional().describe("Required for non-auto modes."),
      targetWork: z.array(z.string().regex(TARGET_WORK_ID_REGEX)).max(150).optional().describe("Start action only. T-XXX and ISS-XXX IDs in work order. Empty or omitted = standard auto mode."),
      report: z.object({
        completedAction: z.string(),
        ticketId: z.string().optional().describe("For ticket_picked"),
        issueId: z.string().optional().describe("For issue_picked"),
        commitHash: z.string().optional().describe("For commit_done"),
        overrideAttribution: z.boolean().optional().describe("When true, bypasses FINALIZE's commit-attribution mismatch on a commit_done report; every use is audited (ISS-982)."),
        overrideOverlap: z.boolean().optional().describe("FINALIZE: accept a files_staged set that includes files untracked at session start; otherwise refused (ISS-988). Not recorded."),
        handoverContent: z.string().optional().describe("Markdown content"),
        verdict: z.string().optional().describe("approve|revise|request_changes|reject"),
        findings: z.array(z.object({
          // ISS-717: id is optional and disposition defaults to "open" so a
          // synthesized lens-shaped finding (which carries severity, category,
          // and description but no id/disposition) validates here instead of
          // being rejected with -32602 before the contradiction guard in the
          // review stage can run. Unknown lens-only fields (lens, evidence,
          // confidence, issueKey, recommendedImpact) are stripped by zod.
          id: z.string().optional(),
          severity: z.string(),
          category: z.string(),
          description: z.string(),
          // ISS-598: subject file for the PLAN_REVIEW scope-drift detector.
          // Deliberately NOT added to the canonical `Finding` interface in
          // session-types.ts, following the existing precedent for `lens`
          // below: an MCP-only observability field read defensively via a
          // Record<string, unknown> cast at its single consumer
          // (plan-review.ts, which builds the DriftFinding passed to
          // plan-review-drift.ts), rather than widening a type every other
          // Finding consumer also uses. Optional: reviewers that cannot cite
          // a file simply omit it and the detector falls back to description
          // text alone.
          file: z.string().max(1024).optional(),
          // ISS-724: declare the synthesized finding's lens identifier so it
          // survives the report boundary. Without it zod strips the field (the
          // object has no .passthrough()), so buildLensHistoryUpdate sees no
          // lens and records every per-lens finding under lens:'unknown',
          // collapsing what should be distinct security/clean-code/error-handling
          // history entries (dedup key is ticketId:stage:lens:category). The
          // other lens-only fields (evidence, issueKey, recommendedImpact) are
          // unused downstream of the report boundary, so they stay stripped.
          // Observability fidelity only -- no behavioral effect on the review.
          lens: z.string().optional(),
          // ISS-556: stays constrained to the enum persisted by
          // SessionStateSchema (a default of "open" can never violate it).
          disposition: z.enum(LENS_FINDING_DISPOSITIONS).default("open").describe(
            "Defaults to 'open' (unresolved this round). " +
            "'addressed' = fixed in this round; 'contested' = false positive, files no issue (do NOT park a valid finding here); " +
            "'deferred' = valid but out of scope, AUTO-FILES a storybloq issue " +
            "(severity 'suggestion' is exempt).",
          ),
          // ISS-1115 D4: provenance, on axes separate from `disposition`.
          // Optional so round 1 and every existing caller are unaffected.
          //
          // DELIBERATELY TERSE. The full taxonomy, and the rule that
          // `reintroduced` still blocks, ship in the round context packet's
          // ORIGIN_RULE, which is in the mandatory payload of EVERY round on
          // all three reviewer routes and survives every budget. Restating it
          // here cost ~1KB on a tools/list payload sent to every client on
          // every connection, to tell a reviewer in advance what it is told
          // again at the moment it reports. See T-460's ratchet below.
          // T-487: the principle this finding violates, per the project's
          // review contract. TOLERANT ON PURPOSE, and the shape matters.
          //
          // A `z.string().min(1)` here, or a bare `.transform` on a string
          // schema, REJECTS the value before it can be normalized -- and a
          // rejection at this boundary is a -32602 for the WHOLE report, so a
          // reviewer sending `principle: ""` would cost a review round over a
          // cosmetic slip. `z.preprocess` over `unknown` absorbs instead:
          // non-strings and blanks become absent, everything else is trimmed
          // and lowercased to match how `projectDecision` keys the contract.
          principle: z.preprocess(
            (v) => {
              if (typeof v !== "string") return undefined;
              const trimmed = v.trim().toLowerCase();
              return trimmed === "" ? undefined : trimmed;
            },
            z.string().optional(),
          ).describe(
            "The review-contract principle this finding violates, lowercase. " +
            "Omit it when no principle fits; omitting is how you say 'names none'.",
          ),
          // T-487: `lensIdsOf` in review-contract.ts reads `contributingLenses`
          // and nothing else, and this object has no `.passthrough()`, so
          // without this key the array is STRIPPED here and a merged lens
          // finding reaches the contract evaluator with no lens ids at all.
          // Coverage then falls back to category (the unreliable half) and the
          // config exemption keyed on lens ids silently stops matching. Same
          // additive fix ISS-724 made for `lens`, for the same reason.
          contributingLenses: z.array(z.string()).optional(),
          dispositionReason: z.string().optional().describe(
            "Why this disposition; for 'deferred', 'owner-accepted-risk' or 'valid-deferred'.",
          ),
          origin: z.enum(["introduced", "pre-existing"]).optional().describe(
            "Did this diff introduce the defect? Absent is read as 'introduced'.",
          ),
          originClass: z.enum(["new", "reintroduced", "unchanged", "introduced-by-fix"])
            .optional().describe(
              "Relation to earlier rounds. 'reintroduced' STILL BLOCKS; it is not an amnesty.",
            ),
          sinceRound: z.number().int().positive().optional().describe(
            "With originClass 'unchanged': the round it has been unchanged since.",
          ),
          // ISS-717: previously omitted from this schema, so the SDK stripped it
          // and the PLAN-redirect guard in the review stages was unreachable.
          recommendedNextState: z.enum(["PLAN", "IMPLEMENT"]).optional().describe(
            "'PLAN' = the approach must be replanned; on a non-approve verdict this " +
            "routes the session back to PLAN.",
          ),
        })).optional(),
        reviewerSessionId: z.string().optional().describe("Codex session ID"),
        reviewer: z.string().optional().describe("Actual reviewer backend used, e.g. 'agent' when codex was unavailable"),
        reviewId: z.string().optional().describe("From review_lenses_prepare/synthesize; pass on lens-backed review_round reports (ISS-720)."),
        capReasons: z.array(z.string()).optional().describe(
          "ISS-950: reviewVerdict.capReasons verbatim. A coverage-only revise routes to a lens re-run, not IMPLEMENT.",
        ),
        // T-488 provenance. Optional, never inferred: with none supplied the
        // round records source "unknown", evidence "none", which is truthful.
        //
        // Deliberately NEARLY UNDESCRIBED, under the T-460 rule these fields
        // would otherwise break: every byte here is paid on every tools/list by
        // every client, and the full guidance already lives in
        // autonomous-mode.md and `storybloq reference`, which are read once by
        // whoever needs it rather than shipped to everyone forever.
        reviewerModel: z.string().optional().describe("Model the reviewer ran on, if known. Omit rather than guess."),
        reviewerTier: z.string().optional(),
        reviewerSource: z.enum(["explicit-pin", "session-default"]).optional(),
        reviewerEvidence: z.enum(["observed", "configured"]).optional().describe(
          "'observed' only if the backend reported what ran; a pin you sent is 'configured'.",
        ),
        reviewerTurnId: z.string().optional(),
        // ISS-1282: checked by the guide, so a wrong shape is a retry, not a -32602.
        reviewReceipts: z.unknown().optional().describe("codex-bridge receipts: code [{cwd,base,head,receipt,models,sessionId}] in chain order; plan {receipt,planSha256,models,sessionId}. Reporter-attested, not bridge-authenticated."),
        implementerModel: z.string().optional().describe("Model IMPLEMENT ran on; pass with implementation_done."),
        implementerTier: z.string().optional(),
        implementerSource: z.enum(["explicit-pin", "session-default"]).optional(),
        implementerEvidence: z.enum(["observed", "configured"]).optional(),
        notes: z.string().optional(),
        // T-527: an open object here; KNOWLEDGE_REVIEW validates it strictly,
        // so a malformed report is a retry naming the field, not a -32602.
        knowledgeImpact: z.record(z.unknown()).optional().describe("For knowledge_reviewed"),
      }).optional().describe("Required for report action"),
    },
  }, (args) => {
    return runGuideCallInOrder(async () => {
      try {
        const sid = (args as Record<string, unknown>).sessionId as string | null;
        if (sid) {
          await withSessionLock(pinnedRoot, async () => {
            const { dir } = resolveGatedSessionDir(sid);
            if (dir) touchLastMcpCallFile(dir);
          });
        }
      } catch { /* best-effort */ }
      return handleAutonomousGuide(pinnedRoot, args as Parameters<typeof handleAutonomousGuide>[1]);
    });
  });

  /**
   * T-494: the item a lens review is about, from the session's own state.
   *
   * Read resiliently and best-effort: a session that cannot be read is not a
   * reason to refuse a review, it is a reason to deliver no citations, which is
   * the same outcome as a review that names no item.
   */
  function sessionItemRef(dir: string | undefined): string | undefined {
    if (!dir) return undefined;
    try {
      // No assertion on the parsed state: the real type is what makes a rename
      // of either field a compile error here rather than a silent stop to
      // delivery, which is the failure this whole scope exists to fix.
      const state = readSessionResilient(dir);
      return state?.ticket?.id ?? state?.currentIssue?.id ?? undefined;
    } catch {
      return undefined;
    }
  }

  // ── T-189: Multi-lens review MCP tools ─────────────────────

  server.registerTool("storybloq_review_lenses_prepare", {
    description: "Step 1 of the multi-lens review: returns complete lens prompts for the agent to spawn as parallel subagents, plus round-cache hits (empty prompt, cachedFindings) that are echoed into synthesize with cached: true instead of spawned. Collect every subagent output, then call storybloq_review_lenses_synthesize.",
    inputSchema: {
      stage: z.enum(["CODE_REVIEW", "PLAN_REVIEW"]),
      diff: z.string().describe("Diff for CODE_REVIEW, plan text for PLAN_REVIEW"),
      changedFiles: z.array(z.string()),
      ticketDescription: z.string().optional(),
      reviewRound: z.number().int().min(1).optional(),
      priorDeferrals: z.array(z.string()).optional().describe("issueKeys of findings deferred in prior rounds"),
      sessionId: z.string().uuid().optional().describe("Persists the round's cache and anchoring artifact for synthesize. Pass the same sessionId, reviewRound, and returned reviewId to synthesize."),
      target: z.string().optional().describe("Ticket or issue under review; its cited rulings reach every lens. Defaults to the session's item."),
    },
  }, async (args) => {
    try {
      const { dir: sDir, unknownId } = resolveGatedSessionDir(args.sessionId);
      if (unknownId) {
        return { content: [{ type: "text" as const, text: withStalenessNote(`Error: session ${unknownId} not found or corrupt`) }], isError: true };
      }
      // T-494: the delivery wiring. `handlePrepare` accepts resolved citations
      // but resolves nothing itself, so without this the lens prompts carry no
      // rulings, the undelivered set is always empty, and the verdict hold can
      // never fire -- the whole mechanism would be inert in production while
      // its unit tests passed. The target is named explicitly or taken from the
      // session's current item.
      const target = args.target ?? sessionItemRef(sDir);
      const citations = target ? await citationsForReviewTarget(pinnedRoot, target) : null;
      const result = handlePrepare({
        ...args,
        projectRoot: pinnedRoot,
        sessionDir: sDir,
        ...(citations?.kind === "resolved" ? { citedRulings: citations.citations } : {}),
        // A NAMED target whose citations could not be resolved is reported,
        // never swallowed. It goes THROUGH handlePrepare rather than being
        // attached to the returned payload here, so the reason reaches the lens
        // prompts and the round's metadata by one route instead of reaching
        // only the agent that made the call. It is reported rather than thrown
        // because a lens review is context packaging, not an acceptance gate:
        // refusing would stop a review the reviewer can still perform. A review
        // that names no item at all owes no rulings and is silent.
        ...(citations?.kind === "unavailable" ? { citedRulingsUnavailable: citations.reason } : {}),
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message.replace(/\/[^\s]+/g, "<path>") : "unknown error";
      return { content: [{ type: "text" as const, text: `Error preparing lens review: ${msg}` }], isError: true };
    }
  });

  server.registerTool("storybloq_review_lenses_synthesize", {
    description: "Step 2 of the multi-lens review: merges every lens subagent output into a ReviewVerdict, classifies findings introduced vs pre-existing, and auto-files the pre-existing ones as new issues. Call after collecting all lens outputs, then pass reviewVerdict to storybloq_review_lenses_judge.",
    inputSchema: {
      stage: z.enum(["CODE_REVIEW", "PLAN_REVIEW"]).optional().describe("Defaults to CODE_REVIEW"),
      lensResults: z.array(z.object({
        lens: z.string().describe("Lens id from prepare's activeLenses"),
        output: z.unknown().describe("The lens subagent's raw JSON object ({status, findings, error, notes}), as an object or JSON string"),
        cached: z.boolean().optional().describe("True when this entry echoes cachedFindings returned by prepare"),
      })).describe("One entry per active lens with its raw output"),
      activeLenses: z.array(z.string()),
      skippedLenses: z.array(z.string()),
      reviewRound: z.number().int().min(1).optional(),
      reviewId: z.string().optional().describe("From prepare; a mismatched or omitted id silently drops prepare's anchoring artifact and cache keys"),
      // T-192: Origin classification inputs
      diff: z.string().optional().describe("Without it, findings are not evidence-anchored (unless prepare persisted an artifact) and not classified introduced vs pre-existing."),
      changedFiles: z.array(z.string()).optional(),
      sessionId: z.string().uuid().optional().describe("Enables anchoring against prepare's artifact and dedup of auto-filed pre-existing issues across rounds."),
      citedRulingsUndelivered: z.record(z.string(), z.array(z.string())).optional().describe("Echo prepare's metadata field. Required without sessionId, or the delivery hold is lost."),
    },
  }, async (args) => {
    try {
      // ISS-945: `handleSynthesize`'s cache write-back (writeToCache,
      // lens-harness/cache.ts) mkdirs the session directory unconditionally
      // when harness meta was read, so an unknown/deleted sessionId must never
      // reach it. The existence check and the handleSynthesize call that may
      // write both run inside ONE withSessionLock acquisition so a concurrent
      // session delete cannot land between them. A sessionless call (no
      // sessionId at all) takes no lock at all -- it never touches a session
      // directory, gated or not.
      const runSynthesize = (dir: string | undefined) => handleSynthesize({
        stage: args.stage,
        // Re-shape at the wire boundary: z.unknown() infers `output` as an
        // optional property; the harness contract requires it present.
        lensResults: args.lensResults.map((r) => ({
          lens: r.lens,
          // Defensive: prepare returns cache hits as a bare cachedFindings
          // array. If the agent echoes that array directly instead of wrapping
          // it in a LensOutput envelope, wrap it here so the cached lens is
          // reused rather than rejected by LensOutputSchema as parse_failed.
          output:
            r.cached && Array.isArray(r.output)
              ? { status: "ok", findings: r.output, error: null, notes: "cache" }
              : r.output,
          ...(r.cached !== undefined ? { cached: r.cached } : {}),
        })),
        metadata: {
          activeLenses: args.activeLenses,
          skippedLenses: args.skippedLenses,
          reviewRound: args.reviewRound ?? 1,
          reviewId: args.reviewId ?? "unknown",
          // T-494: the ONLY route a delivery failure has on a sessionless
          // review. With a sessionId, prepare persisted it and synthesize reads
          // it back from harness meta; without one there is nothing on disk, so
          // an unechoed map means the hold silently does not exist. Synthesize
          // UNIONS this with whatever it read, so echoing it can only ever add
          // a hold, never clear one.
          ...(args.citedRulingsUndelivered ? { citedRulingsUndelivered: args.citedRulingsUndelivered } : {}),
        },
        projectRoot: pinnedRoot,
        sessionId: args.sessionId,
        sessionDir: dir,
        diff: args.diff,
        changedFiles: args.changedFiles,
      });

      let sDir: string | undefined;
      let result: ReturnType<typeof runSynthesize>;

      if (args.sessionId) {
        const sid = args.sessionId;
        const gate = await withSessionLock(pinnedRoot, async () => {
          const dir = sessionDir(pinnedRoot, sid);
          if (!readSessionResilient(dir)) return { ok: false as const, unknownId: sid };
          return { ok: true as const, dir, result: runSynthesize(dir) };
        });
        if (!gate.ok) {
          return { content: [{ type: "text" as const, text: withStalenessNote(`Error: session ${gate.unknownId} not found or corrupt`) }], isError: true };
        }
        sDir = gate.dir;
        result = gate.result;
      } else {
        result = runSynthesize(undefined);
      }

      // T-192: Auto-file pre-existing findings as issues
      const filedIssues: { issueKey: string; issueId: string }[] = [];
      const filingWarnings: { issueKey: string; code: string; message: string }[] = [];
      const filingErrors: { issueKey: string; code: string; message: string }[] = [];
      if (result.preExistingFindings.length > 0) {
        const alreadyFiled = sDir ? readFiledPreexisting(sDir) : new Set<string>();
        const sizeBeforeLoop = alreadyFiled.size;

        for (const f of result.preExistingFindings) {
          const issueKey = generateIssueKey(f);
          if (alreadyFiled.has(issueKey)) continue;

          try {
            const { handleIssueCreate } = await import("../cli/commands/issue.js");
            const severityMap: Record<string, string> = { blocking: "critical", major: "high", minor: "medium" };
            const severity = severityMap[f.severity] ?? "medium";
            const quote = f.snippet?.quote.replace(/\r\n?/g, "\n");
            const quoteLines = quote
              ? quote.endsWith("\n") ? quote.slice(0, -1).split("\n").length : quote.split("\n").length
              : 1;
            const sourceRefs = f.file && f.line != null
              ? [{
                  path: f.file,
                  startLine: f.line,
                  ...(quoteLines > 1
                    ? { endLine: f.line + quoteLines - 1 }
                    : {}),
                  reviewId: args.reviewId ?? "unknown",
                }]
              : undefined;
            const createArgs = {
              title: `[pre-existing] [${f.category}] ${f.description.slice(0, 60)}`,
              severity,
              impact: f.description,
              components: ["review-lenses"],
              relatedTickets: [],
              location: f.file && f.line != null ? [`${f.file}:${f.line}`] : [],
              sourceRefs,
              dedupeKey: generateReviewFilingKey(args.reviewId ?? "unknown", f),
              createdBy: `review-lenses:${f.contributingLenses.join(",")}`,
              // ISS-1113: this path already KNOWS the answer -- it files from
              // `result.preExistingFindings`, the set the classifier put on
              // the pre-existing side of the introduced/pre-existing split --
              // and was throwing it away at the create. Stamped at birth so
              // `recommend` and the issue sweep can act on it without having
              // to re-derive it from the "[pre-existing]" title prefix.
              disposition: "pre_existing",
              metadata: {
                review: {
                  origin: "pre-existing",
                  reviewId: args.reviewId ?? "unknown",
                  findingDisposition: "pre_existing",
                },
              },
            };
            let issueResult;
            try {
              issueResult = await handleIssueCreate(createArgs, "json", pinnedRoot, { recordPossibleDuplicates: true });
            } catch (err) {
              if (!(sourceRefs && err instanceof CliValidationError && err.code === "invalid_input")) {
                throw err;
              }
              filingWarnings.push({
                issueKey,
                code: "source_provenance_omitted",
                message: "The finding was filed without structured source provenance because the source reference could not be normalized.",
              });
              issueResult = await handleIssueCreate(
                { ...createArgs, sourceRefs: undefined },
                "json",
                pinnedRoot,
                { recordPossibleDuplicates: true },
              );
            }

            let issueId: string | undefined;
            try {
              const parsed = JSON.parse(issueResult.output ?? "");
              issueId = parsed?.data?.id;
            } catch {
              const match = issueResult.output?.match(/ISS-\d+/);
              issueId = match?.[0];
            }

            if (issueId) {
              filedIssues.push({ issueKey, issueId });
              alreadyFiled.add(issueKey);
            }
          } catch (err) {
            const message = err instanceof Error
              ? err.message.replace(/\/[^\s]+/g, "<path>")
              : "unknown error";
            filingErrors.push({ issueKey, code: "issue_filing_failed", message });
          }
        }

        if (sDir && alreadyFiled.size > sizeBeforeLoop) {
          const dirForWrite = sDir;
          // ISS-945: re-check existence under the same lock as the write --
          // the filing loop above may have taken a while (one withProjectLock
          // round trip per handleIssueCreate call), long enough for a
          // concurrent session delete to have landed in the meantime. If the
          // session is gone now, skip the write rather than recreating debris;
          // writeFiledPreexisting is already a best-effort dedup file ("dedup
          // may miss on next round, no data loss"), so skipping here is
          // consistent with its existing contract.
          await withSessionLock(pinnedRoot, async () => {
            if (readSessionResilient(dirForWrite)) writeFiledPreexisting(dirForWrite, alreadyFiled);
          });
        }
      }

      const output = { ...result, filedIssues, filingWarnings, filingErrors };
      return { content: [{ type: "text" as const, text: JSON.stringify(output, null, 2) }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message.replace(/\/[^\s]+/g, "<path>") : "unknown error";
      return { content: [{ type: "text" as const, text: `Error synthesizing lens results: ${msg}` }], isError: true };
    }
  });

  server.registerTool("storybloq_review_lenses_judge", {
    description: "Step 3 of the multi-lens review: deterministic final verdict over the ReviewVerdict returned by synthesize -- approve, revise, or reject, where an approve carrying major findings or partial lens coverage returns recommendFixRound true. convergenceHistory damps repeated majors-only recommendations only once rounds stabilize (two prior rounds with zero blocking and non-increasing majors); coverage gaps are never damped.",
    inputSchema: {
      reviewVerdict: z.unknown().describe("From storybloq_review_lenses_synthesize; object or JSON string"),
      convergenceHistory: z.array(z.object({
        round: z.number(),
        verdict: z.string(),
        blocking: z.number(),
        important: z.number(),
        newCode: z.string(),
      })).optional(),
    },
  }, (args) => {
    try {
      let verdictInput = args.reviewVerdict;
      if (typeof verdictInput === "string") {
        try { verdictInput = JSON.parse(verdictInput); } catch { /* schema parse reports it */ }
      }
      const result = handleJudge({
        reviewVerdict: verdictInput,
        convergenceHistory: args.convergenceHistory,
      });
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message.replace(/\/[^\s]+/g, "<path>") : "unknown error";
      return { content: [{ type: "text" as const, text: `Error judging lens verdict: ${msg}` }], isError: true };
    }
  });
}

// ── T-192: Pre-existing finding dedup helpers ─────────────────

const FILED_PREEXISTING_FILE = "filed-preexisting.json";

function readFiledPreexisting(sessionDir: string): Set<string> {
  try {
    const raw = readFileSync(join(sessionDir, FILED_PREEXISTING_FILE), "utf-8");
    const arr = JSON.parse(raw);
    return new Set(Array.isArray(arr) ? arr : []);
  } catch {
    return new Set();
  }
}

function writeFiledPreexisting(sessionDir: string, keys: Set<string>): void {
  try {
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(join(sessionDir, FILED_PREEXISTING_FILE), JSON.stringify([...keys], null, 2));
  } catch {
    // Best-effort; dedup may miss on next round but no data loss
  }
}


/**
 * `storybloq_session_guard` (T-446).
 *
 * Registered in BOTH the full tool set and degraded mode. Degraded mode is the
 * no-project case, which is exactly where the skill runs its Step 0.5 guard
 * first; a tools.ts-only registration would leave it unavailable there.
 *
 * Read-only: it reads each session's `state.json` under `.story/sessions/` and
 * nothing else. It never loads the ledger, which is the point -- this replaces a
 * full `storybloq_status` payload on every invocation.
 */
export function registerSessionGuardTool(server: McpServer, root: string) {
  return server.registerTool("storybloq_session_guard", {
    description:
      "Session ownership verdict: is anything running, and may I write? Reads only .story/sessions/ (no ledger load). overallAction is null when more than one session bears; every per-session verdict is still returned (ISS-898).",
    inputSchema: {
      // Deliberately looser than `storybloq_autonomous_guide`, which pins the
      // same field to CLIENT_TASK_ID_PATTERN. A schema regex rejects the CALL,
      // and the sentence this tool transcribes says the opposite: "Missing or
      // malformed identity never blocks the legacy workflow, but it cannot
      // prove same-task ownership." A malformed id must therefore produce a
      // verdict with `identityUnavailable: true`, not an argument error that
      // leaves the caller with no verdict at all. `normalizeClientTaskId`
      // already applies the pattern and yields null, so the check moves inward
      // rather than disappearing. The guide keeps the strict schema because it
      // MUTATES ownership; this tool only advises.
      clientTaskId: z
        .string()
        .optional()
        .describe("Omit to inherit the client's environment identity (CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID). A malformed id is treated as no identity rather than rejected."),
    },
  }, (args) => {
    // Forwarded unchanged. The evaluator resolves `explicit ?? environment`,
    // matching `currentClientTaskId`, so an MCP caller CANNOT assert
    // "identity unavailable" over a populated environment variable -- omission
    // inherits it. That is deliberate: the guide the tool transcribes resolves
    // its caller the same way ("Claude's inherited session id remains supported
    // when the field is omitted"), and a boundary that could force the identity
    // off would be a new capability, not a transcription of Step 0.5.
    const verdict = evaluateSessionGuard(root, {
      clientTaskId: args.clientTaskId,
    });
    return Promise.resolve({
      content: [{ type: "text" as const, text: JSON.stringify(verdict, null, 2) }],
    });
  });
}

/**
 * T-499: `storybloq_session_intel`. Bypasses `runMcpReadTool` because it
 * must answer WITHOUT a project (transcript-only, read-only), so it is
 * registered in both the full and the degraded set (removed on the post-init
 * swap, the T-446 pattern). Same handler as the CLI: identical numbers.
 */
export function registerSessionIntelTool(server: McpServer, root: string | null) {
  return server.registerTool("storybloq_session_intel", {
    description:
      "Context usage, expected auto-compaction point with provenance, pressure state (ok/advisory/imperative/compact-needed) and session facts. Works without .story/; sessionId or transcript inspects another session read-only.",
    inputSchema: {
      format: z.enum(["md", "json"]).optional().describe("default: md"),
      sessionId: z.string().optional(),
      transcript: z.string().optional().describe("Explicit transcript path"),
      callerModel: z.string().optional().describe("Reported on mismatch, never overrides"),
      full: z.boolean().optional().describe("Whole-transcript read, 64 MiB budget"),
      clientTaskId: z.string().optional(),
    },
  }, async (args) => {
    if (root) { try { touchMcpLiveness(root); } catch { /* best-effort */ } }
    try {
      const { handleSessionIntel } = await import("../cli/commands/session-intel.js");
      const result = handleSessionIntel({
        cwd: root ?? process.cwd(),
        format: args.format ?? "md",
        sessionId: args.sessionId ?? null,
        transcript: args.transcript ?? null,
        callerModel: args.callerModel ?? null,
        full: args.full === true,
        clientTaskId: args.clientTaskId ?? null,
        sampledBy: "mcp-refresh",
      });
      // A handler-reported failure (no session identity, transcript not
      // found or not authorized) is an error to the caller, with the
      // diagnostic output preserved; the CLI sets exit code 1 for the same.
      return result.errorCode
        ? { content: [{ type: "text" as const, text: result.output }], isError: true }
        : { content: [{ type: "text" as const, text: result.output }] };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: formatMcpError("io_error", message, args.format ?? "md") }], isError: true };
    }
  });
}

/**
 * T-502: `storybloq_health`. Like `storybloq_session_intel` and for the same
 * reason, this bypasses `runMcpReadTool`: that pipeline requires a STRING root
 * and loads the ledger, and this tool must answer without a project at all --
 * the no-project case is exactly where a newcomer most needs to be told their
 * CLI is stale or their review bridge is missing. So it is registered in both
 * the full and the degraded set and swapped out on init (the T-446 pattern),
 * takes no banner, and does no `loadProject`.
 *
 * `projectDir` is passed in rather than read here. It is the server's LAUNCH
 * directory, captured once by the entry point and handed down through a
 * RegistrationContext: nothing is captured at import time, so two servers in
 * one process can inspect two different directories, and an init cannot
 * change the value.
 */
export function registerHealthTool(server: McpServer, ledgerRoot: string | null, projectDir: string) {
  return server.registerTool("storybloq_health", {
    // Trimmed first, as the T-460 ratchet intends: what remains is the one
    // sentence that is not already in `storybloq reference` and settings.md,
    // plus the relay instruction, which is the only part a client acts on.
    description:
      "Tooling check: auto-compact window, CLI version, Codex review bridge (launched and answered, not just registered), /story skill, cross-session message delivery. Works without .story/, read-only. Relay each advise message and its fix verbatim.",
    inputSchema: {
      format: z.enum(["md", "json"]).optional().describe("default: md"),
      only: z.array(z.enum(HEALTH_CHECK_IDS)).optional(),
      refresh: z.boolean().optional().describe("Force the registry lookup past the 24h cache"),
    },
  }, async (args) => {
    if (ledgerRoot) { try { touchMcpLiveness(ledgerRoot); } catch { /* best-effort */ } }
    const format = args.format ?? "md";
    try {
      const { handleHealth } = await import("../cli/commands/health.js");
      const result = await handleHealth({ ledgerRoot, projectDir }, format, {
        ...(args.only ? { only: args.only } : {}),
        ...(args.refresh !== undefined ? { refresh: args.refresh } : {}),
      });
      return { content: [{ type: "text" as const, text: result.output }] };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: formatMcpError("io_error", message, format) }], isError: true };
    }
  });
}

/**
 * T-538: the setup engine, the same call as `storybloq setup-apply`. The
 * first line is `[exit N]` (the engine's exit code); the rest is the engine's
 * output verbatim. Registered in the degraded surface too: a setup creates
 * the project, and `afterRun` lets the degraded server swap to the full
 * surface once it exists.
 */
export function registerSetupApplyTool(server: McpServer, root: string, afterRun?: () => Promise<void>) {
  return server.registerTool("storybloq_setup_apply", {
    description:
      "Apply an approved setup payload, resume a setup (resume + setup), or record the owner's resolutions (resolutions + setup). First line [exit N]; relay the rest verbatim.",
    inputSchema: {
      payload: z.unknown().optional().describe("The approved setup payload (a new setup)"),
      resume: z.boolean().optional(),
      setup: z.string().optional().describe("Setup id (SS-...)"),
      resolutions: z.array(z.unknown()).optional().describe("[{target, resolution, ownerWords, reviewRevision?}]"),
    },
  }, async (args) => {
    let text: string;
    let failed = false;
    try {
      const { handleSetupApply } = await import("../cli/commands/setup-apply.js");
      const result = await handleSetupApply(
        { cwd: root, env: process.env, stdin: () => Buffer.from(args.payload === undefined ? "" : JSON.stringify(args.payload)) },
        {
          resume: args.resume === true,
          ...(args.setup !== undefined ? { setup: args.setup } : {}),
          ...(args.resolutions !== undefined ? { resolve: JSON.stringify(args.resolutions) } : {}),
        },
      );
      text = `[exit ${result.exitCode}]\n${result.stdout}`;
      failed = result.exitCode !== 0;
    } catch (err: unknown) {
      text = `[exit 3]\nSetup stopped: ${err instanceof Error ? err.message : String(err)}\n`;
      failed = true;
    }
    if (afterRun) await afterRun();
    return { content: [{ type: "text" as const, text }], ...(failed ? { isError: true } : {}) };
  });
}

/** T-538: `storybloq setup-report`, read-only. */
export function registerSetupReportTool(server: McpServer, root: string) {
  return server.registerTool("storybloq_setup_report", {
    description: "A setup's live report (readiness, first story), or the frozen one with historical. Read-only. First line [exit N].",
    inputSchema: {
      setup: z.string().describe("Setup id (SS-...)"),
      historical: z.boolean().optional(),
    },
  }, async (args) => {
    try {
      const { handleSetupReport } = await import("../cli/commands/setup-apply.js");
      const result = await handleSetupReport({ cwd: root, env: process.env, stdin: () => Buffer.alloc(0) }, { setup: args.setup, historical: args.historical === true });
      return { content: [{ type: "text" as const, text: `[exit ${result.exitCode}]\n${result.stdout}` }], ...(result.exitCode !== 0 ? { isError: true } : {}) };
    } catch (err: unknown) {
      return { content: [{ type: "text" as const, text: `[exit 3]\nSetup report: ${err instanceof Error ? err.message : String(err)}\n` }], isError: true };
    }
  });
}

/** T-538 S3a-2: `storybloq setup-verify`, the same handler. First line [exit N]. */
export function registerSetupVerifyTool(server: McpServer, root: string) {
  return server.registerTool("storybloq_setup_verify", {
    description: "Run an establishment ticket's test command; verified completes it and turns its stages on. First line [exit N]; relay the rest verbatim.",
    inputSchema: {
      ticket: z.string().describe("The establishment ticket (T-...)"),
      resolve: z.enum(["adapter", "leave-off", "stop"]).optional().describe("The owner's answer to an unreadable run"),
      argv: z.array(z.string()).optional().describe("Adapter command words, run with no shell"),
      drop: z.array(z.string()).optional().describe("Inherited variables the adapter drops"),
      ownerWords: z.string().optional().describe("The owner's words; required with resolve"),
      run: z.string().optional().describe("The stopped run's 16 hex; required with resolve"),
      reopen: z.boolean().optional().describe("Reopen a ticket closed without a result"),
    },
  }, async (args) => {
    try {
      const { handleSetupVerify } = await import("../cli/commands/setup-verify.js");
      const result = await handleSetupVerify({ cwd: root, env: process.env }, args);
      return { content: [{ type: "text" as const, text: `[exit ${result.exitCode}]\n${result.stdout}` }], ...(result.exitCode !== 0 ? { isError: true } : {}) };
    } catch (err: unknown) {
      return { content: [{ type: "text" as const, text: `[exit 2]\nSetup-verify refused: ${err instanceof Error ? err.message : String(err)}\n` }], isError: true };
    }
  });
}

/**
 * T-507: the seat roster, read-only. Writes stay CLI-only (`storybloq roster
 * start|heartbeat|end`), the Mod's path; an agent that wants the roster
 * changed by hand shells out, so a hand write is never mistaken for a Mod's.
 */
/** T-573 slice 1: machine-wide device custody; clear is CLI-only (a human action). */
export function registerDeviceTool(server: McpServer, root: string) {
  return server.registerTool("storybloq_device", {
    description: "Machine-wide device custody: hold, return (with check), who, list. Custody only, never permission.",
    inputSchema: {
      action: z.enum(["hold", "return", "who", "list"]),
      id: z.string().max(64).optional(),
      kind: z.enum(["phone", "tablet", "slot", "simulator"]).optional(),
      label: z.string().max(40).optional(),
      check: z.string().max(200).optional(),
      clientTaskId: z.string().optional(),
    },
  }, async (args) => {
    const { handleDevice } = await import("../cli/commands/device.js");
    try {
      const text = await handleDevice(args.action, { id: args.id, kind: args.kind, label: args.label, check: args.check, clientTaskId: args.clientTaskId }, { projectRoot: root });
      return { content: [{ type: "text" as const, text }] };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: sanitizeDisplayText(message, 600) }], isError: true };
    }
  });
}

export function registerRosterGetTool(server: McpServer, root: string) {
  return server.registerTool("storybloq_roster_get", {
    description:
      "Seat roster: live sessions and subagents (Bus merged) with live/stale/terminal counts; terminal hidden unless all. Read-only.",
    inputSchema: {
      format: z.enum(["md", "json"]).optional().describe("default: md"),
      all: z.boolean().optional().describe("Include terminal seats"),
    },
  }, async (args) => {
    return runMcpReadTool(root, (ctx) => handleRosterList(ctx, { all: args.all === true }), undefined, args.format ?? "md");
  });
}

/**
 * T-477 section 3: writes a self-reported milestone onto the caller's own
 * presence record via the heavy-path locked read-modify-write
 * (`core/presence-enrichment.ts`). Same optional `clientTaskId` shape as
 * `storybloq_status` (section 2.2) -- client is always inferred, never a
 * separate explicit field. Write-time validation (`MilestoneWriteSchema`)
 * runs here, not in `presence/record.ts`'s slim-binary reader (section 3.3).
 */
export function registerSessionMilestoneTool(server: McpServer, root: string) {
  return server.registerTool("storybloq_session_milestone", {
    description:
      "Report a self-described work milestone (implementing/gate-hold/blocked-external/reviewing) onto this session's own presence record, for duet/arrangement visibility. Self-reported, never a computed verdict. On lock contention or write failure, returns an explicit machine-readable retryable error rather than a false success.",
    inputSchema: {
      kind: z.enum(["implementing", "gate-hold", "blocked-external", "reviewing"]),
      gateName: utf8ByteLimitedString(MAX_GATE_NAME_BYTES, "gateName").optional().describe("Required when kind is gate-hold"),
      note: utf8ByteLimitedString(MAX_MILESTONE_NOTE_BYTES, "note").optional(),
      clientTaskId: z
        .string()
        .optional()
        .describe("Omit to inherit the client's environment identity (CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID)."),
    },
  }, async (args) => {
    try { touchMcpLiveness(root); } catch { /* best-effort */ }
    const parsed = MilestoneWriteSchema.safeParse({
      kind: args.kind,
      ...(args.gateName !== undefined ? { gateName: args.gateName } : {}),
      ...(args.note !== undefined ? { note: args.note } : {}),
    });
    if (!parsed.success) {
      return {
        content: [{
          type: "text" as const,
          text: `Invalid milestone input: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
        }],
        isError: true,
      };
    }
    const result = handleSessionMilestone(root, parsed.data, args.clientTaskId);
    return {
      content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }],
      ...(result.ok ? {} : { isError: true }),
    };
  });
}
