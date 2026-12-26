/**
 * Consolidated yargs command registration for the CLI.
 *
 * Each register*Command function wires up yargs command definitions with
 * the corresponding handler from the commands/ directory. This file imports
 * from run.ts (EPIPE listener) and is therefore CLI-only -- MCP must never
 * import this module.
 */
import { applyFieldAliases } from "../core/input-aliases.js";
import type { Argv } from "yargs";
import type { CodexReviewKind } from "./commands/codex-review.js";
import type { SetupClient } from "./commands/setup-skill.js";
import { runReadCommand, runReadCommandWithRoot, runDeleteCommand, writeOutput, outputFormatOf, applyHandlerWarnings, runBoardWrite, type BoardWriteArgv } from "./run.js";
import {
  addFormatOption,
  addCommitOption,
  parseOutputFormat,
  parseTicketId,
  parseIssueId,
  parseNoteId,
  parseLessonId,
  normalizeTags,
  readStdinContent,
  resolveCliNodeRoot,
  CliValidationError,
} from "./helpers.js";
import { arrayOption, arrayOptions, arrayPositional } from "./array-options.js";
import { handleIssueSearch } from "./commands/issue-search.js";
import { checkIssueCreateArgs, ISSUE_TEMPLATE, templatePrefill } from "./commands/issue-template.js";
import {
  handleCapabilityList,
  handleCapabilityGet,
  handleCapabilityMatch,
  handleCapabilityAdd,
  handleCapabilityUpdate,
  handleCapabilityCheck,
  handleCapabilityDefer,
  handleCapabilityRestore,
  type CapabilityWriteInput,
} from "./commands/capability.js";
import {
  handleTermList,
  handleTermGet,
  handleTermMatch,
  handleTermCheck,
  handleTermAdd,
  handleTermUpdate,
  handleTermRemove,
  handleTermDefer,
  handleTermRestore,
  type TermWriteInput,
} from "./commands/term.js";
import { handleBrief, handleBriefRebase } from "./commands/brief.js";
import { handleLedgerRestore } from "./commands/ledger.js";

// Shared comma/empty/trim/emptyAfterSplit combinations. See array-options.ts for
// what each axis means and ISS-886 for why they are declared per registration.
/** Newly comma-enabled list of atomic values. */
const SPLIT_LIST = {
  comma: "split",
  empty: "drop",
  trim: "segments",
  emptyAfterSplit: "reject",
} as const;
/** Already split commas before ISS-886: trims every value and clears on a lone separator. */
const LEGACY_SPLIT_LIST = {
  comma: "split",
  empty: "drop",
  trim: "always",
  emptyAfterSplit: "drop",
} as const;
/** Payload value where a comma is legal; blank entries were already dropped. */
const LITERAL_DROP_BLANK = { comma: "literal", empty: "drop", trim: "never" } as const;
/** Payload value where a comma is legal and a blank must still reach validation. */
const LITERAL_KEEP_BLANK = { comma: "literal", empty: "preserve", trim: "never" } as const;

/** ISS-1436: the answer inputs of `ruling create`, refused by name when incomplete. */
function answerArgs(argv: Record<string, unknown>): { answers?: CheckpointAnswer; citesAnswers?: CheckpointAnswer[] } {
  const answers = answersFromFlags({
    answers: argv.answers as string | undefined,
    generation: argv["answers-generation"] as number | undefined,
    revision: argv["answers-revision"] as number | undefined,
    digest: argv["answers-digest"] as string | undefined,
    artifact: argv["answers-artifact"] as string | undefined,
  });
  const typed = ((argv["cites-answer"] as string[] | undefined) ?? []).map(parseCitesAnswer);
  return { ...(answers ? { answers } : {}), ...(typed.length > 0 ? { citesAnswers: typed } : {}) };
}
import { parseMetadataValue } from "./commands/metadata.js";
import type { CheckpointAnswer } from "../core/checkpoint-lifecycle.js";
import { formatError, formatLedgerIntegrity, noProjectFoundOutput, ExitCode, successEnvelope } from "../core/output-formatter.js";
import { discoverIntegrityRoot, scanLedgerIntegrity } from "../core/ledger-integrity.js";
import type { IssueSourceRefInput } from "../models/issue.js";

// Handler imports -- read handlers
import { handleStatus } from "./commands/status.js";
import { handleValidateWithSourceRefs } from "./commands/validate.js";
import { handleRepair, computeRepairs } from "./commands/repair.js";
import { handleReconcile } from "./commands/reconcile.js";
import { handleTeamDoctor } from "./commands/team-doctor.js";
import {
  handleHandoverList,
  handleHandoverLatest,
  handleHandoverGet,
  handleHandoverCreate,
  handleHandoverTemplate,
  handleHandoverLines,
  handleHandoverContinue,
  lineageFlagsFromArgv,
} from "./commands/handover.js";
import { handleBlockerList, handleBlockerAdd, handleBlockerClear } from "./commands/blocker.js";
import {
  handleTicketList,
  handleTicketGetWithGit,
  handleTicketListWithGit,
  handleTicketNext,
  handleTicketBlocked,
  handleTicketCreate,
  handleTicketUpdate,
  handleTicketMetaGet,
  handleTicketMetaSet,
  handleTicketMetaUnset,
  handleTicketDelete,
  handleTicketUnclaim,
  handleTicketStart,
} from "./commands/ticket.js";
import {
  handleIssueList,
  handleIssueGetWithGit,
  handleIssueCreate,
  handleIssueUpdate,
  handleIssueMetaGet,
  handleIssueMetaSet,
  handleIssueMetaUnset,
  handleIssueAppend,
  handleIssueDelete,
} from "./commands/issue.js";
import {
  handleNoteList,
  handleNoteGet,
  handleNoteCreate,
  handleNoteUpdate,
  handleNoteDelete,
} from "./commands/note.js";
import {
  handleArrangementList,
  handleArrangementGet,
  handleArrangementCreate,
  handleArrangementUpdate,
  handleArrangementCompact,
  handleArrangementRotate,
  handleArrangementRebind,
} from "./commands/arrangement.js";
import { ARRANGEMENT_LIFECYCLE, ARRANGEMENT_ROLES, type ArrangementParty } from "../models/arrangement.js";
import { handleDuetCoordinate, parseDuetOperation } from "./commands/duet.js";
import {
  handleRulingList,
  handleRulingGetWithLedger,
  handleRulingCurrent,
  handleRulingCreate,
  handleRulingSupersede,
  handleRulingPropose,
  handleRulingAccept,
  handleRulingWithdraw,
  handleRulingComplete,
  handleRulingExpire,
  RULING_LIST_FILTERS,
  type NarrativeArgs,
  parseCitesAnswer,
  answersFromFlags,
} from "./commands/ruling.js";
import { RULING_ATTRIBUTIONS } from "../models/ruling.js";
import type { OutputFormat as RulingOutputFormat } from "../models/types.js";
import type { CommandResult as RulingCommandResult } from "./types.js";
import { handleLandings } from "./commands/landings.js";
import {
  handleGateAckGet,
  handleGateAckList,
  handleGateAckCreate,
  handleGateAckContest,
} from "./commands/gate-ack.js";
import {
  handleEarmarkGet,
  handleEarmarkReserve,
  handleEarmarkAssign,
  handleEarmarkRelease,
} from "./commands/earmark.js";
import { EARMARK_ROLES } from "../models/types.js";
import {
  handleLessonList,
  handleLessonGet,
  handleLessonDigest,
  handleLessonCreate,
  handleLessonUpdate,
  handleLessonReinforce,
  handleLessonDelete,
  LESSON_STATUSES,
  LESSON_SOURCES,
} from "./commands/lesson.js";
import { handleRecommend } from "./commands/recommend.js";
import { handleDispatchRecommend, handleDispatch } from "./commands/dispatch.js";
import {
  handleNodeAdd,
  handleNodeLink,
  handleNodeRegister,
  handleNodeUnregister,
  handleNodeUnlink,
  resolveOrchestratorArg,
  handleNodeRemove,
  handleNodeUpdate,
  handleNodeList,
} from "./commands/node.js";
import {
  handlePhaseList,
  handlePhaseCurrent,
  handlePhaseTickets,
  handlePhaseCreate,
  handlePhaseRename,
  handlePhaseMove,
  handlePhaseDelete,
} from "./commands/phase.js";

// Re-export init's register (init has no handler separation)
export { registerInitCommand } from "./commands/init.js";
export { registerBusCommand } from "./commands/bus.js";

// New T-084 handler imports
import { handleRecap } from "./commands/recap.js";
import { handleReviewStats } from "./commands/review-stats.js";
import { handleExport } from "./commands/export.js";
import { handleSnapshot } from "./commands/snapshot.js";

// Reference command
import { handleReference } from "./commands/reference.js";

// Selftest command
import { handleSelftest } from "./commands/selftest.js";
import { KEEP_ABSENT_ISSUE_FIELDS, KEEP_ABSENT_TICKET_FIELDS, type KeepAbsentField } from "../core/keep-absent.js";

function parseIssueSourceRefs(values: string[] | undefined): IssueSourceRefInput[] | undefined {
  if (!values) return undefined;
  return values.map((value, index) => {
    try {
      const parsed = JSON.parse(value) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("expected a JSON object");
      }
      return parsed as IssueSourceRefInput;
    } catch (err) {
      throw new CliValidationError(
        "invalid_input",
        `Invalid --source-ref value ${index + 1}: ${(err as Error).message}`,
      );
    }
  });
}

function addNodeOption<T>(y: Argv<T>): Argv<T & { node: string | undefined }> {
  return y.option("node", {
    type: "string",
    describe: 'Node name (orchestrator only). Operates on that node\'s .story/ instead of the orchestrator\'s. Pass "." for the orchestrator\'s own board.',
  }) as Argv<T & { node: string | undefined }>;
}

function resolveRootWithNode(
  orchRoot: string,
  nodeName: string | undefined,
  requireWrite: boolean,
  format: string,
): { ok: true; root: string } | { ok: false; output: string } {
  if (!nodeName) return { ok: true, root: orchRoot };
  const resolved = resolveCliNodeRoot(orchRoot, nodeName, requireWrite);
  if (!resolved.ok) {
    return { ok: false, output: formatError(resolved.code, resolved.error, format) };
  }
  return { ok: true, root: resolved.root };
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

/** ISS-1436: the pending owner checkpoints, oldest first, in owner language. */
export function registerWaitingCommand(yargs: Argv): Argv {
  return yargs.command(
    "waiting",
    "Pending owner checkpoints, oldest first: recommendation, default if unanswered, due date",
    (y) => addNodeOption(addFormatOption(y)),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const nodeName = argv.node as string | undefined;
      const { handleWaiting } = await import("./commands/checkpoint.js");
      if (nodeName) {
        const orchRoot = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
        if (!orchRoot) { writeOutput(formatError("not_found", "No .story/ project found.", format), format); process.exitCode = ExitCode.USER_ERROR; return; }
        const eff = resolveRootWithNode(orchRoot, nodeName, false, format);
        if (!eff.ok) { writeOutput(eff.output, format); process.exitCode = ExitCode.USER_ERROR; return; }
        await runReadCommandWithRoot(format, eff.root, handleWaiting);
      } else {
        await runReadCommand(format, handleWaiting);
      }
    },
  );
}

export function registerStatusCommand(yargs: Argv): Argv {
  return yargs.command(
    "status",
    "Project summary",
    (y) =>
      addFormatOption(y)
        .option("client-task-id", { type: "string", describe: "Explicit caller identity, if not resolvable from the session" })
        .option("compact", {
          type: "boolean",
          default: false,
          describe: "T-320: reduced JSON payload (JSON only; ignores --format)",
        }),
    async (argv) => {
      const compact = argv.compact as boolean | undefined;
      // T-320: compact is JSON regardless of --format, and that has to be
      // decided HERE, before runReadCommand -- its usage-advisory/token-
      // pressure pushes (emitCliBanner) append Markdown prose to stdout
      // whenever they fire, which corrupts a compact body if format is
      // still "md" at that point.
      const format = compact ? "json" : parseOutputFormat(argv.format);
      const clientTaskId = argv["client-task-id"] as string | undefined;
      // T-501: status is the /story priming call and the only CLI surface
      // that shows (and consumes) the usage-cost advisory.
      let statusRoot: string | null = null;
      await runReadCommand(format, (ctx) => {
        statusRoot = ctx.root;
        return handleStatus(ctx, clientTaskId, { compact });
      }, { usageAdvisory: true });
      // T-528: the CLI status refreshes the decisions projection (structural,
      // 3 s). The MCP status tool stays read-only: it never reaches this.
      if (statusRoot !== null) await (await import("./commands/projection.js")).refreshProjectionAfterWrite(statusRoot);
    },
  );
}

// ---------------------------------------------------------------------------
// projection (T-528)
// ---------------------------------------------------------------------------

export function registerProjectionCommand(yargs: Argv): Argv {
  return yargs.command(
    "projection",
    "The decisions projection the Mac app reads (.story/cache/decisions-projection.json)",
    (y) =>
      y
        .command(
          "write",
          "Regenerate the decisions projection, with a full freshness check",
          (y: Argv) => addCommitOption(((y2) => addFormatOption(y2))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            const result = await runBoardWrite(argv, format, async () => (await import("./commands/projection.js")).handleProjectionWrite(format, root));
            writeOutput(result.output, format);
            process.exitCode = result.exitCode ?? ExitCode.OK;
          },
        )
        .demandCommand(1, "Specify a subcommand: write")
        .strict(),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// validate
// ---------------------------------------------------------------------------

export function registerValidateCommand(yargs: Argv): Argv {
  return yargs.command(
    "validate",
    "Reference integrity + schema checks",
    (y) => addFormatOption(y.option("integrity-only", {
      type: "boolean",
      default: false,
      describe: "Scan JSON and known schemas without loading project state",
    })),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const discovered = (
        await import("../core/project-root-discovery.js")
      ).discoverProjectRoot();
      const root = discovered ?? await discoverIntegrityRoot();
      if (!root) {
        writeOutput(formatError("not_found", "No .story/ project found.", format), format);
        process.exitCode = ExitCode.USER_ERROR;
        return;
      }

      const integrityOnly = argv["integrity-only"] as boolean;
      const integrity = await scanLedgerIntegrity(root, {
        includeAuxiliary: integrityOnly,
      });
      if (integrityOnly || !integrity.valid) {
        writeOutput(formatLedgerIntegrity(integrity, format), format);
        process.exitCode = integrity.valid ? ExitCode.OK : ExitCode.VALIDATION_ERROR;
        return;
      }

      await runReadCommandWithRoot(format, root, handleValidateWithSourceRefs);
    },
  );
}

export function registerRepairCommand(yargs: Argv): Argv {
  return yargs.command(
    "repair",
    "Fix stale references in .story/ data",
    (y) => y
      .option("dry-run", { type: "boolean", default: false, describe: "Show what would be fixed without writing" })
      .option("canonicalize-refs", { type: "boolean", default: false, describe: "Rewrite display-ID refs to canonical form" }),
    async (argv) => {
      const dryRun = argv["dry-run"] as boolean;
      const canonicalizeRefs = argv["canonicalize-refs"] as boolean;
      if (dryRun) {
        await runReadCommand("md", (ctx) => handleRepair(ctx, true));
      } else {
        // Write mode: load, compute, apply minimal patches atomically (ISS-738:
        // patches target the raw on-disk JSON, never loader-hydrated entities).
        const { withProjectLock } = await import("../core/project-loader.js");
        const { applyRepairPatches } = await import("./commands/repair.js");
        const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
        await withProjectLock(root, { strict: false }, async ({ state, warnings }) => {
          const result = computeRepairs(state, warnings, { canonicalizeRefs });
          if (result.error) {
            writeOutput(result.error, "md");
            process.exitCode = ExitCode.USER_ERROR;
            return;
          }
          if (result.fixes.length === 0) {
            writeOutput("No stale references found. Project is clean.", "md");
            return;
          }
          await applyRepairPatches(root, result.patches);
          const lines = [`Fixed ${result.fixes.length} stale reference(s):`, ""];
          for (const fix of result.fixes) {
            lines.push(`- ${fix.entity}.${fix.field}: ${fix.description}`);
          }
          writeOutput(lines.join("\n"), "md");
        });
      }
    },
  );
}

// ---------------------------------------------------------------------------
// reconcile
// ---------------------------------------------------------------------------

export function registerReconcileCommand(yargs: Argv): Argv {
  return yargs.command(
    "reconcile",
    "Detect and fix duplicate displayIds across all entity types",
    (y) =>
      addFormatOption(y
        .option("dry-run", { type: "boolean", default: false, describe: "Show what would change without writing" })
        .option("ci", { type: "boolean", default: false, describe: "Exit non-zero if duplicates found, no mutations" })
        .option("rebalance-ranks", { type: "boolean", default: false, describe: "Also rebalance fractional ranks" })),
    async (argv) => {
      const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
      const result = await handleReconcile(root, {
        dryRun: argv["dry-run"] as boolean,
        ci: argv.ci as boolean,
        rebalanceRanks: argv["rebalance-ranks"] as boolean,
        format: (argv.format as "md" | "json") ?? "md",
      });
      writeOutput(result.output, outputFormatOf(argv.format));
      if (result.exitCode !== undefined && result.exitCode !== 0) {
        process.exitCode = result.exitCode;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// conflicts + resolve
// ---------------------------------------------------------------------------

export function registerConflictsCommand(yargs: Argv): Argv {
  return yargs.command(
    "conflicts",
    "View merge conflicts in .story/ items",
    (y) =>
      y
        .command(
          "list",
          "List all items with unresolved conflicts",
          (y2) => addFormatOption(y2, 'an {"ok", "data"} object (or {"ok", "error"} on failure)'),
          async (argv) => {
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) { writeOutput(noProjectFoundOutput(argv.format, "ok"), outputFormatOf(argv.format)); process.exitCode = ExitCode.USER_ERROR; return; }
            const { handleConflictsList } = await import("./commands/conflicts.js");
            const result = await handleConflictsList(root, (argv.format as "md" | "json") ?? "md");
            writeOutput(result.output, outputFormatOf(argv.format));
          },
        )
        .command(
          "show <id>",
          "Show field-level conflict detail for an item",
          (y2) =>
            addFormatOption(y2
              .positional("id", { type: "string", demandOption: true, describe: "Entity ID" })
              .option("addenda-union", { type: "boolean", describe: "Print only the union JSON of an issue's addenda conflict (for resolve --value-file)" }), 'an {"ok", "data"} object (or {"ok", "error"} on failure)'),
          async (argv) => {
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            // ISS-1509: the union export answers before any ordinary response,
            // a missing project included; a failure leaves stdout empty, so a
            // pipe into resolve writes nothing.
            if (argv["addenda-union"] === true) {
              try {
                if (argv.format === "json") throw new Error("--addenda-union prints the union JSON itself; it takes no --format json.");
                if (!root) throw new Error("No .story/ project found.");
                const { handleAddendaUnionExport } = await import("./commands/conflicts.js");
                process.stdout.write((await handleAddendaUnionExport(argv.id as string, root)) + "\n");
              } catch (err) {
                process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
                process.exitCode = ExitCode.USER_ERROR;
              }
              return;
            }
            if (!root) { writeOutput(noProjectFoundOutput(argv.format, "ok"), outputFormatOf(argv.format)); process.exitCode = ExitCode.USER_ERROR; return; }
            const { handleConflictsShow } = await import("./commands/conflicts.js");
            const result = await handleConflictsShow(argv.id as string, root, (argv.format as "md" | "json") ?? "md");
            writeOutput(result.output, outputFormatOf(argv.format));
            if (result.exitCode) process.exitCode = result.exitCode;
          },
        )
        .demandCommand(1, ""),
    () => {},
  );
}

export function registerResolveCommand(yargs: Argv): Argv {
  return yargs.command(
    // T-529: the positional is `target`, not `id`, because `--id` names a
    // catalog entry and yargs gives a positional and an option of one name a
    // single key (the positional wins and the flag is lost).
    "resolve <target>",
    "Resolve merge conflicts on a .story/ item",
    (y) =>
      addFormatOption(arrayOptions(y
        .positional("target", { type: "string", demandOption: true, describe: "Entity ID, config, roadmap, capabilities or glossary" })
        .option("field", { type: "string", describe: "Resolve a specific field" })
        .option("use", { type: "string", choices: ["ours", "theirs"], describe: "Pick a side" })
        .option("value", { type: "string", describe: "Custom value (JSON)" })
        .option("value-file", { type: "string", describe: "Custom value read from a JSON file; --value-file=- reads stdin" })
        .option("id", { type: "string", describe: "Catalog only: the entry whose records to resolve" })
        .option("group", { type: "string", describe: "Catalog only: resolve an entry's coupled group (with --id)" })
        .option("invariant", { type: "number", describe: "Catalog only: the invariant conflict to resolve, numbered as conflicts show prints it" })
        .option("keep", { type: "string", describe: "With --invariant: keep this term, delete the other claimants. With --receipt or --receipt-conflict: ours, theirs or both. With --field receipts, landings or receiptResolutions: both (the union)" })
        .option("receipt", { type: "string", describe: "Resolve a receipt conflict by receipt id (with --keep ours|theirs|both)" })
        .option("receipt-conflict", { type: "string", describe: "Resolve an opaque receipt conflict by its oc- id (with --keep ours|theirs|both)" }), {
        rename: { comma: "literal", empty: "preserve", trim: "never", describe: "With --invariant: <id> <new value>" },
        "drop-alias": { comma: "literal", empty: "preserve", trim: "never", describe: "With --invariant: <id> <alias>" },
      }), 'an {"ok", "data"} object (or {"ok", "error"} on failure)'),
    async (argv) => {
      const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
      if (!root) { writeOutput(noProjectFoundOutput(argv.format, "ok"), outputFormatOf(argv.format)); process.exitCode = ExitCode.USER_ERROR; return; }
      try {
        const { handleResolve } = await import("./commands/conflicts.js");
        let parsedValue: unknown;
        // ISS-1509: a value too long for an argument comes from a file or stdin, as strict JSON.
        if (argv["value-file"] !== undefined) {
          if (argv.value !== undefined) throw new Error("--value and --value-file are exclusive.");
          const path = argv["value-file"] as string;
          const text = path === "-" ? await (await import("./helpers.js")).readStdinContent() : (await import("node:fs")).readFileSync(path, "utf-8");
          if (text.trim().length === 0) throw new Error(`--value-file ${path} is empty; nothing written.`);
          try { parsedValue = JSON.parse(text); } catch { throw new Error(`--value-file ${path} is not valid JSON; nothing written.`); }
        } else if (argv.value !== undefined) {
          try { parsedValue = JSON.parse(argv.value as string); } catch { parsedValue = argv.value; }
        }
        const result = await handleResolve(argv.target as string, root, {
          field: argv.field as string | undefined,
          use: argv.use as "ours" | "theirs" | undefined,
          value: parsedValue,
          entityId: argv.id,
          group: argv.group,
          invariant: argv.invariant as number | undefined,
          rename: argv.rename as string[] | undefined,
          dropAlias: argv["drop-alias"] as string[] | undefined,
          keep: argv.keep,
          receipt: argv.receipt as string | undefined,
          receiptConflict: argv["receipt-conflict"] as string | undefined,
          format: (argv.format as "md" | "json") ?? "md",
        });
        writeOutput(result.output, outputFormatOf(argv.format));
        if (result.exitCode) process.exitCode = result.exitCode;
      } catch (err: unknown) {
        // ISS-910: same rule the gc and team-reserve adapters already follow
        // (ISS-805 R3) -- a post-validation handler failure still honors
        // --format json, emitting one parseable { ok:false, error } object
        // rather than prose an automated caller cannot read.
        const message = err instanceof Error ? err.message : String(err);
        writeOutput(
          argv.format === "json" ? JSON.stringify({ ok: false, error: message }, null, 2) : message,
          outputFormatOf(argv.format),
        );
        process.exitCode = ExitCode.USER_ERROR;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// gc
// ---------------------------------------------------------------------------

export function registerGcCommand(yargs: Argv): Argv {
  return yargs.command(
    "gc",
    "Remove tombstoned files past retention period",
    (y) =>
      addFormatOption(y
        .option("apply", {
          type: "boolean",
          default: false,
          describe: "Actually delete files (default is dry-run)",
        })
        .option("force", {
          type: "boolean",
          default: false,
          describe: "Remove referenced tombstones too",
        })
        .option("retention-days", {
          type: "number",
          default: 30,
          describe: "Retention period in days",
        }), 'an {"ok", "data"} object (or {"ok", "error"} on failure)'),
    async (argv) => {
      const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
      if (!root) {
        writeOutput(noProjectFoundOutput(argv.format, "ok"), outputFormatOf(argv.format));
        process.exitCode = ExitCode.USER_ERROR;
        return;
      }
      const gcFormat = (argv.format as "md" | "json") ?? "md";
      try {
        const { handleGc } = await import("./commands/gc.js");
        const result = await handleGc(root, {
          apply: argv.apply as boolean,
          force: argv.force as boolean,
          retentionDays: argv["retention-days"] as number,
          format: gcFormat,
        });
        writeOutput(result.output, gcFormat);
        if (result.exitCode) process.exitCode = result.exitCode;
      } catch (err: unknown) {
        // ISS-805 R3: a post-validation handler failure must still honor
        // --format json, emitting one parseable { ok:false, error } object.
        const message = err instanceof Error ? err.message : String(err);
        writeOutput(
          gcFormat === "json"
            ? JSON.stringify({ ok: false, error: message }, null, 2)
            : message,
          gcFormat,
        );
        process.exitCode = ExitCode.USER_ERROR;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// merge-driver
// ---------------------------------------------------------------------------

export function registerMergeDriverCommand(yargs: Argv): Argv {
  return yargs.command(
    "merge-driver [ancestor] [ours] [theirs] [pathname]",
    "Git merge driver for .story/ JSON files",
    (y) =>
      y
        .positional("ancestor", { type: "string", describe: "Base (common ancestor) file path" })
        .positional("ours", { type: "string", describe: "Our (HEAD) file path" })
        .positional("theirs", { type: "string", describe: "Their (incoming) file path" })
        .positional("pathname", { type: "string", describe: "Logical file path (%P)" })
        .option("protocol", { type: "number", describe: "Driver protocol the registration requires (4: owner checkpoints; 5: resolution kinds)" })
        .option("capabilities", { type: "boolean", default: false, describe: "Print the driver's capabilities as JSON and exit" }),
    async (argv) => {
      const { handleMergeDriver, mergeDriverCapabilities, isSupportedMergeDriverProtocol, unsupportedProtocolMessage } = await import("./commands/merge-driver.js");
      const protocol = argv.protocol as number | undefined;
      if (argv.capabilities) {
        // The same predicate the merge path refuses with; an omitted
        // protocol answers for the current one.
        if (protocol !== undefined && !isSupportedMergeDriverProtocol(protocol)) {
          process.stderr.write(`storybloq merge-driver: ${unsupportedProtocolMessage(protocol)}\n`);
          process.exitCode = 2;
          return;
        }
        process.stdout.write(JSON.stringify(mergeDriverCapabilities(protocol)) + "\n");
        process.exitCode = 0;
        return;
      }
      const [ancestor, ours, theirs, pathname] = [argv.ancestor, argv.ours, argv.theirs, argv.pathname] as (string | undefined)[];
      if (ancestor === undefined || ours === undefined || theirs === undefined || pathname === undefined) {
        process.stderr.write("storybloq merge-driver: expected <ancestor> <ours> <theirs> <pathname>\n");
        process.exitCode = 2;
        return;
      }
      process.exitCode = await handleMergeDriver(ancestor, ours, theirs, pathname, protocol);
    },
  );
}

// ---------------------------------------------------------------------------
// board-id (C-v4.1 section 2, ISS-1433)
// ---------------------------------------------------------------------------

export function registerBoardIdCommand(yargs: Argv): Argv {
  const run = async (argv: Record<string, unknown>, fn: (root: string, format: "md" | "json") => Promise<{ output: string; exitCode?: number }>) => {
    const format = (argv.format as "md" | "json") ?? "md";
    const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
    if (!root) { writeOutput(noProjectFoundOutput(argv.format as never, "ok"), outputFormatOf(argv.format as never)); process.exitCode = ExitCode.USER_ERROR; return; }
    try {
      const result = await fn(root, format);
      writeOutput(result.output, format);
      if (result.exitCode) process.exitCode = result.exitCode;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      writeOutput(format === "json" ? JSON.stringify({ ok: false, error: message }, null, 2) : message, format);
      process.exitCode = ExitCode.USER_ERROR;
    }
  };
  return yargs.command(
    "board-id",
    "The board's durable id in config.json",
    (y) =>
      y.command(
        "init",
        "Mint this board's id and commit only config.json (refused when one exists)",
        (y2) => addFormatOption(y2, 'an {"ok", "data"} object (or {"ok", "error"} on failure)'),
        async (argv) => run(argv, async (root, format) => (await import("./commands/board-id.js")).handleBoardIdInit(root, format)),
      )
      .command(
        "adopt",
        "Replace this clone's board id with the one on the default branch, clearing a board-identity conflict",
        (y2) => addFormatOption(y2
          .option("ref", { type: "string", default: "origin/main", describe: "The default-branch ref to read the landed id from" }), 'an {"ok", "data"} object (or {"ok", "error"} on failure)'),
        async (argv) => run(argv, async (root, format) => (await import("./commands/board-id.js")).handleBoardIdAdopt(root, { ref: argv.ref as string }, format)),
      )
      .demandCommand(1, "Specify a board-id subcommand: init or adopt"),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// receipt add / receipts (C-v4.1 commit 3, ISS-1435)
// ---------------------------------------------------------------------------

export function registerReceiptCommand(yargs: Argv): Argv {
  return yargs
    .command(
      "receipt",
      "Proof receipts on tickets and issues",
      (y) =>
        y.command(
          "add <target>",
          "Append a test, mutant, review or device receipt (the same handler as storybloq_receipt_add)",
          (y2) => addCommitOption(addFormatOption(arrayOptions(y2
            .positional("target", { type: "string", demandOption: true, describe: "Ticket or issue id the receipt sits on" })
            .option("kind", { type: "string", demandOption: true, describe: "test, mutant, review or device" })
            .option("sha", { type: "string", demandOption: true, describe: "Full commit id" })
            .option("result", { type: "string", demandOption: true, describe: "pass, fail or error" })
            .option("base", { type: "string", describe: "review: full base id of the reviewed range" })
            .option("unit", { type: "string", describe: "device: the unit the result proves" })
            .option("built-from", { type: "string", describe: "Attestation: the sha the build came from" })
            .option("built-clean", { type: "boolean", describe: "Attestation: built from a clean tree" })
            .option("built-dirty", { type: "boolean", describe: "Attestation: built from a dirty tree" })
            .option("data", { type: "string", describe: "Per-kind data as JSON" })
            .option("command", { type: "string", describe: "The command run (stored, never executed)" })
            .option("evidence", { type: "string", describe: "Repo-relative path or sha256" })
            .option("repo", { type: "string", describe: "Registry alias of the repo the sha belongs to" }), {
              covers: { comma: "split", emptyAfterSplit: "reject", empty: "drop", trim: "always", describe: "device: the children proved" },
              supersedes: { comma: "split", emptyAfterSplit: "reject", empty: "drop", trim: "always", describe: "Receipt ids this attempt replaces" },
            }), 'an {"ok", "data"} object (or {"ok", "error"} on failure)')),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            const flags: Record<string, unknown> = {};
            for (const k of ["kind", "sha", "result", "base", "unit", "covers", "builtFrom", "builtClean", "builtDirty", "supersedes", "data", "command", "evidence", "repo"]) {
              if (argv[k] !== undefined) flags[k] = argv[k];
            }
            const { handleReceiptAddCommand } = await import("./commands/receipt.js");
            const result = await runBoardWrite(argv, format, async () => handleReceiptAddCommand(root, String(argv.target), flags, format === "json" ? "json" : "md"));
            writeOutput(result.output, format);
            process.exitCode = result.exitCode ?? ExitCode.OK;
          },
        )
        .demandCommand(1, "Specify a receipt subcommand: add")
        .strict(),
      () => {},
    )
    .command(
      "receipts <id> [item]",
      "One page of a ticket's or issue's receipts, 20 per page; receipts check <id> --sha|--range: is it ready to land there",
      (y) => addFormatOption(y
        .positional("id", { type: "string", demandOption: true, describe: "Ticket or issue id, or check" })
        .positional("item", { type: "string", describe: "With check: the ticket or issue id" })
        .option("page", { type: "number", describe: "Page number, from 1" })
        .option("sha", { type: "string", describe: "check: the full candidate sha" })
        .option("range", { type: "string", describe: "check: the candidate <base>..<head>, full shas" })),
      async (argv) => {
        const format = parseOutputFormat(argv.format);
        const { handleReceiptsCommand, handleReceiptsCheck } = await import("./commands/receipt.js");
        if (argv.id === "check" && argv.item !== undefined) {
          await runReadCommand(format, (ctx) => handleReceiptsCheck(ctx.root, String(argv.item), { sha: argv.sha as string | undefined, range: argv.range as string | undefined }, format as "md" | "json"));
          return;
        }
        if (argv.item !== undefined) { writeOutput(formatError("invalid_input", `Unexpected argument ${String(argv.item)}: did you mean receipts check ${String(argv.item)}?`, format), format); process.exitCode = ExitCode.USER_ERROR; return; }
        await runReadCommand(format, (ctx) => handleReceiptsCommand(String(argv.id), argv.page as number | undefined, ctx));
      },
    );
}

// ---------------------------------------------------------------------------
// proof (C-v4.1 commit 5, ISS-1433)
// ---------------------------------------------------------------------------

export function registerProofCommand(yargs: Argv): Argv {
  const run = async (argv: Record<string, unknown>, fn: (root: string, format: "md" | "json") => Promise<{ output: string; exitCode?: number }>) => {
    const format = (argv.format as "md" | "json") ?? "md";
    const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
    if (!root) { writeOutput(noProjectFoundOutput(argv.format as never, "ok"), outputFormatOf(argv.format as never)); process.exitCode = ExitCode.USER_ERROR; return; }
    try {
      const result = await fn(root, format);
      writeOutput(result.output, format);
      if (result.exitCode) process.exitCode = result.exitCode;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      writeOutput(format === "json" ? JSON.stringify({ ok: false, error: message }, null, 2) : message, format);
      process.exitCode = ExitCode.USER_ERROR;
    }
  };
  const fmt = 'an {"ok", "data"} object (or {"ok", "error"} on failure)';
  return yargs.command(
    "proof <ref> [sub] [target]",
    "Whether a ticket or issue is proven by real-device receipts, with one page of evidence",
    (y) =>
      addFormatOption(y
        .positional("ref", { type: "string", demandOption: true, describe: "ID, <alias>:ID or <boardId>:ID; or non-code to edit the non-code list" })
        .positional("sub", { type: "string", describe: "With ref non-code: add, remove or list" })
        .positional("target", { type: "string", describe: "With non-code add or remove: the ticket or issue" })
        .option("page", { type: "number", describe: "Evidence page, from 1" })
        .option("reason", { type: "string", describe: "non-code add: why the item holds no code (at most 200 bytes)" })
        .option("commit", { type: "boolean", default: false, describe: "non-code add/remove: commit only config.json" }), fmt),
    async (argv) => {
      const ref = String(argv.ref);
      const { handleProofCommand, handleNonCodeAdd, handleNonCodeList, handleNonCodeRemove } = await import("./commands/proof.js");
      if (ref !== "non-code") {
        await run(argv, (root, format) => handleProofCommand(root, ref, argv.page as number | undefined, format));
        return;
      }
      const sub = argv.sub as string | undefined;
      const target = argv.target as string | undefined;
      if (sub === "list") await run(argv, async (root, format) => handleNonCodeList(root, format));
      else if ((sub === "add" || sub === "remove") && target !== undefined) {
        await run(argv, (root, format) => (sub === "add"
          ? handleNonCodeAdd(root, target, argv.reason as string | undefined, argv.commit === true, format)
          : handleNonCodeRemove(root, target, argv.commit === true, format)));
      } else {
        writeOutput("Usage: storybloq proof non-code add <ref> --reason <text> | remove <ref> | list", "md");
        process.exitCode = ExitCode.USER_ERROR;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// team
// ---------------------------------------------------------------------------

export function registerTeamCommand(yargs: Argv): Argv {
  return yargs.command(
    "team",
    "Team-mode commands",
    (y) =>
      y.command(
        "doctor",
        "Run team health checks on the project",
        (y2) =>
          addFormatOption(y2
            .option("ci", { type: "boolean", default: false, describe: "Exit non-zero on error-level findings" })),
        async (argv) => {
          const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
          const result = await handleTeamDoctor(root, {
            ci: argv.ci as boolean,
            format: (argv.format as "md" | "json") ?? "md",
          });
          writeOutput(result.output, outputFormatOf(argv.format));
          if (result.exitCode !== undefined && result.exitCode !== 0) {
            process.exitCode = result.exitCode;
          }
        },
      )
      .command(
        "reserve <type>",
        "Reserve display IDs via remote git refs",
        (y2) =>
          addFormatOption(y2
            .positional("type", { type: "string", demandOption: true, choices: ["tickets", "issues", "notes", "lessons"], describe: "Entity type" })
            .option("count", { type: "number", default: 1, describe: "Number of IDs to reserve (1-100)" }), 'an {"ok", "data"} object (or {"ok", "error"} on failure)'),
        async (argv) => {
          const reserveFormat = (argv.format as "md" | "json") ?? "md";
          // ISS-805 R1: validate --count BEFORE project discovery so the JSON
          // error envelope wins even outside a project. The shared helper is
          // also used inside handleReserve, so the check is not duplicated ad hoc.
          const { handleReserve, validateReserveCount, formatReserveCountError } = await import("./commands/reserve.js");
          const countError = validateReserveCount(argv.count as number);
          if (countError) {
            const res = formatReserveCountError(countError, reserveFormat);
            writeOutput(res.output, reserveFormat);
            if (res.exitCode) process.exitCode = res.exitCode;
            return;
          }
          const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
          if (!root) { writeOutput(noProjectFoundOutput(argv.format, "ok"), outputFormatOf(argv.format)); process.exitCode = ExitCode.USER_ERROR; return; }
          try {
            const result = await handleReserve(root, argv.type as "tickets" | "issues" | "notes" | "lessons", argv.count as number, reserveFormat);
            writeOutput(result.output, reserveFormat);
            if (result.exitCode) process.exitCode = result.exitCode;
          } catch (err: unknown) {
            // ISS-805 R3: a post-validation handler failure must still honor
            // --format json, emitting one parseable { ok:false, error } object.
            const message = err instanceof Error ? err.message : String(err);
            writeOutput(
              reserveFormat === "json"
                ? JSON.stringify({ ok: false, error: message }, null, 2)
                : message,
              reserveFormat,
            );
            process.exitCode = ExitCode.USER_ERROR;
          }
        },
      )
      .command(
        "init",
        "Enable team mode on this project",
        (y2) =>
          addFormatOption(y2
            .option("claim-staleness-hours", { type: "number", describe: "Hours before a claim is considered stale (default 48)" })
            .option("id-allocator", { type: "string", choices: ["local", "git-refs"], describe: "ID allocation strategy: local (default) needs no remote but divergent branches can mint duplicate display ids (run `storybloq reconcile` after merges); git-refs reserves ids via remote refs, preventing collisions at the source" }), "its own top-level result object with no envelope"),
        async (argv) => {
          const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
          if (!root) { writeOutput(noProjectFoundOutput(argv.format, "ok"), outputFormatOf(argv.format)); process.exitCode = ExitCode.USER_ERROR; return; }
          const { handleTeamInit } = await import("./commands/team-init.js");
          const result = await handleTeamInit(root, {
            claimStalenessHours: argv["claim-staleness-hours"] as number | undefined,
            idAllocator: argv["id-allocator"] as "local" | "git-refs" | undefined,
            format: (argv.format as "md" | "json") ?? "md",
          });
          writeOutput(result.output, outputFormatOf(argv.format));
          if (result.exitCode !== 0) process.exitCode = result.exitCode;
        },
      )
      .command(
        "setup",
        "Install git merge driver and .gitattributes for team mode",
        (y2) => addFormatOption(y2, "its own top-level result object with no envelope"),
        async (argv) => {
          const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
          if (!root) { writeOutput(noProjectFoundOutput(argv.format, "ok"), outputFormatOf(argv.format)); process.exitCode = ExitCode.USER_ERROR; return; }
          const { handleTeamSetup } = await import("./commands/team-setup.js");
          const result = await handleTeamSetup(root, { format: (argv.format as "md" | "json") ?? "md" });
          writeOutput(result.output, outputFormatOf(argv.format));
          if (result.exitCode !== 0) process.exitCode = result.exitCode;
        },
      )
      .command(
        "config",
        "Show or set team configuration",
        (y) =>
          y
            .command(
              "show",
              "Show current team configuration",
              (y2) => addFormatOption(y2),
              async (argv) => {
                const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
                if (!root) { writeOutput(noProjectFoundOutput(argv.format, "envelope"), outputFormatOf(argv.format)); process.exitCode = ExitCode.USER_ERROR; return; }
                const { handleTeamConfigShow } = await import("./commands/team-config.js");
                const result = handleTeamConfigShow(root, parseOutputFormat(argv.format));
                writeOutput(result.output, outputFormatOf(argv.format));
              },
            )
            .command(
              "set <key> <value>",
              "Set a team configuration value",
              (y2) =>
                addFormatOption(
                  y2
                    .positional("key", { type: "string", demandOption: true, describe: "Config key" })
                    .positional("value", { type: "string", demandOption: true, describe: "Config value (JSON or string)" }),
                ),
              async (argv) => {
                const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
                if (!root) { writeOutput(noProjectFoundOutput(argv.format, "envelope"), outputFormatOf(argv.format)); process.exitCode = ExitCode.USER_ERROR; return; }
                const { handleTeamConfigSet } = await import("./commands/team-config.js");
                const result = await handleTeamConfigSet(root, argv.key as string, argv.value as string, parseOutputFormat(argv.format));
                writeOutput(result.output, outputFormatOf(argv.format));
              },
            )
            .demandCommand(1, "Specify: show or set"),
        () => {},
      )
      .demandCommand(1, ""),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// migrate
// ---------------------------------------------------------------------------

export function registerMigrateCommand(yargs: Argv): Argv {
  return yargs.command(
    "migrate",
    "Migrate config schema to latest version",
    (y) =>
      addFormatOption(y
        .option("dry-run", {
          type: "boolean",
          default: false,
          describe: "Show proposed changes without writing",
        })),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const dryRun = argv["dry-run"] as boolean;
      const { handleMigrate } = await import("./commands/migrate.js");
      const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
      if (!root) {
        writeOutput(formatError("not_found", "No .story/ project found.", format), format);
        process.exitCode = ExitCode.USER_ERROR;
        return;
      }
      const result = await handleMigrate(root, format, { dryRun });
      writeOutput(result.output, format);
      if (result.errorCode) {
        process.exitCode = ExitCode.USER_ERROR;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// handover
// ---------------------------------------------------------------------------

export function registerHandoverCommand(yargs: Argv): Argv {
  return yargs.command(
    "handover",
    "Handover operations",
    (y) =>
      y
        .command(
          "list",
          "List handover filenames (newest first)",
          (y2) => addFormatOption(y2),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, handleHandoverList);
          },
        )
        .command(
          "latest",
          "Content of most recent handover(s)",
          (y2) =>
            addFormatOption(
              y2
                .option("count", {
                  type: "number",
                  default: 1,
                  describe: "Number of recent handovers to return (default: 1)",
                })
                .option("brief", {
                  type: "boolean",
                  describe:
                    "T-320: structured record digest (continuation/blocked/owner-gated/carried plus trajectory) instead of full bodies",
                })
                .option("priming", {
                  type: "boolean",
                  describe:
                    "T-320/T-497: full body at or under 12,000 bytes per handover, else the same structured digest as --brief",
                })
                .option("as", { type: "string", describe: "Client task id whose handover line to read" }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const brief = argv.brief as boolean | undefined;
            const priming = argv.priming as boolean | undefined;
            let count = Math.max(1, Math.floor(argv.count as number));
            // T-320: capped at 10 ONLY for brief/priming, matching
            // storybloq_handover_latest's existing MCP schema (z.number()
            // .max(10)) -- the cross-handover budget's H=14,200 is only sized
            // for a window this small. The plain default path (neither flag)
            // is untouched: it never had a count cap and must stay that way.
            if (brief || priming) count = Math.min(10, count);
            const as = argv.as as string | undefined;
            await runReadCommand(format, (ctx) =>
              handleHandoverLatest(ctx, count, { brief, priming, ledger: true, as }),
            );
          },
        )
        .command(
          "get <filename>",
          "Content of a specific handover",
          (y2) =>
            addFormatOption(
              y2.positional("filename", {
                type: "string",
                demandOption: true,
                describe: "Handover filename (e.g. 2026-03-19-session.md)",
              }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const filename = argv.filename as string;
            await runReadCommand(format, (ctx) =>
              handleHandoverGet(filename, ctx, { ledger: true }),
            );
          },
        )
        .command(
          "create",
          "Create a new handover document",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOption(y2
                .option("content", {
                  type: "string",
                  describe: "Handover content (markdown string)",
                })
                .option("stdin", {
                  type: "boolean",
                  describe: "Read content from stdin",
                })
                .option("slug", {
                  type: "string",
                  default: "session",
                  describe: "Slug for filename (e.g. phase5b-wrapup)",
                })
                .option("continues", {
                  type: "string",
                  describe: "Handover file this one continues (links it to that line)",
                })
                .option("new-line", {
                  type: "boolean",
                  describe: "Start a new line of handovers",
                })
                .option("role", {
                  type: "string",
                  describe: "Role label for the line (default: the parent's)",
                })
                .option("from", {
                  type: "string",
                  describe: "Handover a new line starts from",
                })
                .option("as", {
                  type: "string",
                  describe: "Client task id whose handover line this continues",
                }), "absorbs", {
                  // A handover file name never holds a comma, so split is safe.
                  // Empty values are preserved, not dropped: an absorbs value the
                  // parser dropped silently would leave open a tip the author
                  // believes closed, so a malformed value must reach the handler,
                  // which names it.
                  comma: "split",
                  emptyAfterSplit: "reject",
                  empty: "preserve",
                  trim: "segments",
                  requireValue: "Name the handover file whose line this one closes.",
                  describe: "End of another line this handover closes (repeatable)",
                })
                .conflicts("content", "stdin")
                .check((argv) => {
                  if (!argv.content && !argv.stdin) {
                    throw new Error(
                      "Specify either --content or --stdin",
                    );
                  }
                  return true;
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError("not_found", "No .story/ project found.", format),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }

            let content: string;
            if (argv.stdin) {
              if (process.stdin.isTTY) {
                writeOutput(
                  formatError("invalid_input", "Cannot read from stdin: no pipe detected. Use --content instead.", format),
                  format,
                );
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const chunks: Buffer[] = [];
              for await (const chunk of process.stdin) {
                chunks.push(chunk as Buffer);
              }
              content = Buffer.concat(chunks).toString("utf-8");
            } else {
              content = argv.content as string;
            }

            try {
              const lineage = lineageFlagsFromArgv(argv);
              const result = await runBoardWrite(argv, format, async () => handleHandoverCreate(
                content,
                argv.slug as string,
                format,
                root,
                {},
                lineage,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "template",
          "Scaffold a new handover document (category headings, Carried forward, marker)",
          (y2) =>
            addFormatOption(
              y2
                .option("override", {
                  type: "string",
                  describe:
                    "Override line body: recommended=<id> worked=<id> because=<text>",
                })
                .option("as", { type: "string", describe: "Client task id whose handover line to scaffold from" })
                .option("new-line", { type: "boolean", describe: "Start a new handover line; nothing is carried forward" })
                .option("role", { type: "string", describe: "With --new-line: the line's role label" })
                .option("from", { type: "string", describe: "With --new-line: the handover the line branches from" }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const override = argv.override as string | undefined;
            const as = argv.as as string | undefined;
            const newLine = argv.newLine as boolean | undefined;
            const role = argv.role as string | undefined;
            const from = argv.from as string | undefined;
            await runReadCommand(format, (ctx) =>
              handleHandoverTemplate(ctx, { override, as, newLine, role, from }),
            );
          },
        )
        .command(
          "lines",
          "Show handover lines: the default line, open tips, forks and broken links",
          (y2) =>
            addFormatOption(
              y2.option("all", {
                type: "boolean",
                describe: "Also show tips absorbed by another handover",
              }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const all = argv.all === true;
            await runReadCommand(format, (ctx) => handleHandoverLines(ctx, { all }));
          },
        )
        .command(
          "continue [file]",
          "Put this session on a handover line (its memo), or back on the default line",
          (y2) =>
            addFormatOption(
              y2
                .positional("file", { type: "string", describe: "The tip handover to continue" })
                .option("default", { type: "boolean", describe: "Return to the default line" })
                .option("fork", { type: "boolean", describe: "Continue a handover that is not a tip, or with an incomplete scan" })
                .option("as", { type: "string", describe: "Client task id to continue for" }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) => handleHandoverContinue(ctx, {
              file: argv.file as string | undefined,
              toDefault: argv.default === true,
              fork: argv.fork === true,
              as: argv.as as string | undefined,
            }));
          },
        )
        .demandCommand(1, "Specify a handover subcommand: list, latest, get, create, template, lines, continue")
        .strict(),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// blocker
// ---------------------------------------------------------------------------

export function registerBlockerCommand(yargs: Argv): Argv {
  return yargs.command(
    "blocker",
    "Blocker operations",
    (y) =>
      y
        .command(
          "list",
          "List all blockers",
          (y2) => addFormatOption(y2),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, handleBlockerList);
          },
        )
        .command(
          "add",
          "Add a new blocker",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .option("name", {
                  type: "string",
                  demandOption: true,
                  describe: "Blocker name",
                })
                .option("note", {
                  type: "string",
                  describe: "Optional note",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleBlockerAdd(
                {
                  name: argv.name as string,
                  note: argv.note as string | undefined,
                },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "clear",
          "Clear (resolve) a blocker",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .option("name", {
                  type: "string",
                  demandOption: true,
                  describe: "Blocker name to clear",
                })
                .option("note", {
                  type: "string",
                  describe: "Optional note",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleBlockerClear(
                argv.name as string,
                argv.note as string | undefined,
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .demandCommand(1, "Specify a blocker subcommand: list, add, clear")
        .strict(),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// ticket
// ---------------------------------------------------------------------------

export function registerTicketCommand(yargs: Argv): Argv {
  return yargs.command(
    "ticket",
    "Ticket operations",
    (y) =>
      y
        .command(
          "list",
          "List tickets",
          (y2) =>
            addNodeOption(addFormatOption(
              y2
                .option("status", {
                  type: "string",
                  describe: "Filter by status",
                })
                .option("phase", {
                  type: "string",
                  describe: "Filter by phase",
                })
                .option("type", {
                  type: "string",
                  describe: "Filter by type",
                })
                .option("priority", {
                  type: "string",
                  describe: "Filter by priority (p0-p3; p2 includes tickets with none set)",
                })
                .option("waiting-on", {
                  type: "string",
                  describe: "Filter by who the ticket waits on (owner, external, none; none includes unset)",
                }),
            )),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const nodeName = argv.node as string | undefined;
            if (nodeName) {
              const orchRoot = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
              if (!orchRoot) { writeOutput(formatError("not_found", "No .story/ project found.", format), format); process.exitCode = ExitCode.USER_ERROR; return; }
              const eff = resolveRootWithNode(orchRoot, nodeName, false, format);
              if (!eff.ok) { writeOutput(eff.output, format); process.exitCode = ExitCode.USER_ERROR; return; }
              await runReadCommandWithRoot(format, eff.root, (ctx) =>
                handleTicketListWithGit({ status: argv.status as string | undefined, phase: argv.phase as string | undefined, type: argv.type as string | undefined, priority: argv.priority as string | undefined, waitingOn: argv["waiting-on"] as string | undefined }, ctx),
              );
            } else {
              await runReadCommand(format, (ctx) =>
                handleTicketListWithGit({ status: argv.status as string | undefined, phase: argv.phase as string | undefined, type: argv.type as string | undefined, priority: argv.priority as string | undefined, waitingOn: argv["waiting-on"] as string | undefined }, ctx),
              );
            }
          },
        )
        .command(
          "get <id>",
          "Get ticket details",
          (y2) =>
            addFormatOption(
              y2.positional("id", {
                type: "string",
                demandOption: true,
                describe: "Ticket ID (e.g. T-001)",
              }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseTicketId(argv.id as string);
            await runReadCommand(format, (ctx) => handleTicketGetWithGit(id, ctx));
          },
        )
        .command(
          "next",
          "Suggest next ticket to work on",
          (y2) => addFormatOption(y2).option("count", {
            type: "number",
            default: 1,
            describe: "Number of candidates to suggest (1-10)",
          }),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const raw = Number(argv.count) || 1;
            const count = Math.max(1, Math.min(10, Math.floor(raw)));
            await runReadCommand(format, (ctx) => handleTicketNext(ctx, count));
          },
        )
        .command(
          "blocked",
          "List blocked tickets",
          (y2) => addFormatOption(y2),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, handleTicketBlocked);
          },
        )
        .command(
          "create",
          "Create a new ticket",
          (y: Argv) => addCommitOption(((y2) =>
            addNodeOption(addFormatOption(
              arrayOptions(y2
                .option("title", {
                  type: "string",
                  demandOption: true,
                  describe: "Ticket title",
                })
                .option("type", {
                  type: "string",
                  demandOption: true,
                  describe: "Ticket type",
                })
                .option("phase", {
                  type: "string",
                  describe: "Phase ID (default: the current phase when the project has phases; \"\" leaves it unphased)",
                })
                .option("priority", {
                  type: "string",
                  describe: "Priority, how soon: p0, p1, p2, p3 (unset reads as p2)",
                })
                .option("waiting-on", {
                  type: "string",
                  describe: "Who the ticket waits on: owner, external, none (none removes it)",
                })
                .option("description", {
                  type: "string",
                  describe: "Ticket description",
                })
                .option("stdin", {
                  type: "boolean",
                  describe: "Read description from stdin",
                })
                .option("parent-ticket", {
                  type: "string",
                  describe: "Parent ticket ID (makes this a sub-ticket)",
                })
                // ISS-1482: hidden alias, read as --description with a note.
                .option("impact", { type: "string", hidden: true, describe: "Alias for --description" })
                .conflicts("impact", "stdin")
                .conflicts("description", "stdin"),
              {
                "blocked-by": { ...SPLIT_LIST, describe: "IDs of blocking tickets" },
                "cites-ruling": { ...SPLIT_LIST, describe: "Ruling IDs this ticket cites (e.g. r-[canonical])" },
              },
            ))))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const orchRoot = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!orchRoot) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            const eff = resolveRootWithNode(orchRoot, argv.node as string | undefined, true, format);
            if (!eff.ok) {
              writeOutput(eff.output, format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const aliased = applyFieldAliases("ticket", { description: argv.description as string | undefined, impact: argv.impact as string | undefined });
              let description = (aliased.args.description as string | undefined) ?? "";
              if (argv.stdin) {
                description = await readStdinContent();
              }
              const result = await runBoardWrite(argv, format, async () => handleTicketCreate(
                {
                  title: argv.title as string,
                  type: argv.type as string,
                  // ISS-1112: absent means not chosen (defaulted); "" is an explicit unphased choice.
                  phase: argv.phase === "" ? null : (argv.phase as string | undefined),
                  description,
                  ...(aliased.notes.length > 0 && { aliasNotes: aliased.notes }),
                  blockedBy: (
                    argv["blocked-by"] as string[] | undefined ?? []
                  ),
                  parentTicket:
                    argv["parent-ticket"] === "" ? null : (argv["parent-ticket"] as string | undefined) ?? null,
                  citesRuling: argv["cites-ruling"] as string[] | undefined,
                  priority: argv.priority as string | undefined,
                  waitingOn: argv["waiting-on"] as string | undefined,
                },
                format,
                eff.root,
              ));
              writeOutput(applyHandlerWarnings(result.output, format, result.warnings ?? []), format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "update <id>",
          "Update a ticket",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Ticket ID (e.g. T-001)",
                })
                .option("status", {
                  type: "string",
                  describe: "New status",
                })
                .option("title", {
                  type: "string",
                  describe: "New title",
                })
                .option("type", {
                  type: "string",
                  describe: "New type",
                })
                .option("phase", {
                  type: "string",
                  describe: "New phase ID",
                })
                .option("priority", {
                  type: "string",
                  describe: "Priority, how soon: p0, p1, p2, p3 (unset reads as p2)",
                })
                .option("waiting-on", {
                  type: "string",
                  describe: "Who the ticket waits on: owner, external, none (none removes it)",
                })
                .option("order", {
                  type: "number",
                  describe: "New sort order",
                })
                .option("description", {
                  type: "string",
                  describe: "New description",
                })
                .option("stdin", {
                  type: "boolean",
                  describe: "Read description from stdin",
                })
                .option("parent-ticket", {
                  type: "string",
                  describe: "Parent ticket ID",
                })
                .choices("keep-absent", [...KEEP_ABSENT_TICKET_FIELDS])
                .option("node", {
                  type: "string",
                  describe: "Node name (orchestrator only)",
                })
                .option("force", {
                  type: "boolean",
                  default: false,
                  describe: "Complete a claimed ticket without proving ownership (T-442)",
                })
                .option("clear-cites-rulings", {
                  type: "boolean",
                  describe: "Clear all cited rulings",
                })
                .option("owner-line", {
                  type: "string",
                  describe: "One owner-facing sentence, no ids (\"\" clears)",
                })
                .option("resolution-kind", {
                  type: "string",
                  choices: ["withdrawn"],
                  describe:
                    "Close the ticket as withdrawn, not delivered (needs --reason and a complete ticket; add --status complete to complete it now). " +
                    "Refused while a live ticket waits on it or on an umbrella above it. Without this flag, --status complete on a withdrawn ticket makes it delivered, and reopening drops the withdrawal",
                })
                .option("reason", {
                  type: "string",
                  describe: "Why the ticket is withdrawn (with --resolution-kind withdrawn)",
                })
                .option("git-check", {
                  type: "boolean",
                  describe: "--no-git-check completes without the gitState.requireCommitOnComplete check",
                })
                // ISS-1482: hidden alias, read as --description with a note.
                .option("impact", { type: "string", hidden: true, describe: "Alias for --description" })
                .conflicts("impact", "stdin")
                .conflicts("description", "stdin")
                .conflicts("cites-ruling", "clear-cites-rulings")
                .conflicts("add-cites-ruling", ["cites-ruling", "clear-cites-rulings"]),
              {
                "blocked-by": { ...SPLIT_LIST, describe: "IDs of blocking tickets" },
                "add-blocked-by": { ...SPLIT_LIST, describe: "IDs to add to the blocking tickets, keeping the existing ones (not with --blocked-by)" },
                "keep-absent": {
                  ...LITERAL_DROP_BLANK,
                  describe: "Leave this field absent when the stored ticket has no such key and the value passed is empty (for the Mac app)",
                },
                "cross-node-blocked-by": {
                  ...LEGACY_SPLIT_LIST,
                  describe: "Cross-node blocking refs (e.g. engine:T-001). Bare flag clears.",
                },
                "add-cites-ruling": { ...SPLIT_LIST, describe: "Ruling IDs added to the existing ones" },
                "cites-ruling": {
                  ...SPLIT_LIST,
                  describe: "Ruling IDs this ticket cites (replaces existing)",
                  requireValue: "Use --clear-cites-rulings to clear.",
                },
              },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseTicketId(argv.id as string);
            const orchRoot = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!orchRoot) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            const eff = resolveRootWithNode(orchRoot, argv.node as string | undefined, true, format);
            if (!eff.ok) {
              writeOutput(eff.output, format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const aliased = applyFieldAliases("ticket", { description: argv.description as string | undefined, impact: argv.impact as string | undefined });
              let description = aliased.args.description as string | undefined;
              if (argv.stdin) {
                description = await readStdinContent();
              }
              // Splitting and trimming now happen at parse time, but the presence
              // conversion must stay: handleTicketUpdate treats null as "remove the
              // field" while an empty array would persist crossNodeBlockedBy: [].
              const rawCrossNode = argv["cross-node-blocked-by"] as string[] | undefined;
              const crossNodeBlockedBy: string[] | null | undefined =
                rawCrossNode === undefined
                  ? undefined
                  : rawCrossNode.length > 0 ? rawCrossNode : null;
              const result = await runBoardWrite(argv, format, async () => handleTicketUpdate(
                id,
                {
                  status: argv.status as string | undefined,
                  title: argv.title as string | undefined,
                  type: argv.type as string | undefined,
                  phase: argv.phase === "" ? null : argv.phase as string | undefined,
                  order: argv.order as number | undefined,
                  description,
                  ...(aliased.notes.length > 0 && { aliasNotes: aliased.notes }),
                  blockedBy: argv["blocked-by"] as string[] | undefined,
                  addBlockedBy: argv["add-blocked-by"] as string[] | undefined,
                  crossNodeBlockedBy,
                  parentTicket: argv["parent-ticket"] === "" ? null : argv["parent-ticket"] as string | undefined,
                  citesRuling: argv["cites-ruling"] as string[] | undefined,
                  addCitesRuling: argv["add-cites-ruling"] as string[] | undefined,
                  clearCitesRulings: argv["clear-cites-rulings"] as boolean | undefined,
                  ownerLine: argv["owner-line"] as string | undefined,
                  resolutionKind: argv["resolution-kind"] as string | undefined,
                  reason: argv.reason as string | undefined,
                  priority: argv.priority as string | undefined,
                  waitingOn: argv["waiting-on"] as string | undefined,
                  ...(argv["git-check"] === false ? { noGitCheck: true } : {}),
                },
                format,
                eff.root,
                argv.force as boolean,
                { keepAbsent: argv["keep-absent"] as KeepAbsentField[] | undefined },
              ));
              writeOutput(applyHandlerWarnings(result.output, format, result.warnings ?? []), format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "meta <operation> <id> [path] [value]",
          "Get, set, or unset custom ticket metadata",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("operation", {
                  type: "string",
                  demandOption: true,
                  choices: ["get", "set", "unset"],
                  describe: "Metadata operation",
                })
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Ticket ID (e.g. T-001)",
                })
                .positional("path", {
                  type: "string",
                  describe: "Custom metadata path, using dot notation for nested values",
                })
                .positional("value", {
                  type: "string",
                  describe: "JSON value for set; wrap strings in quotes",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseTicketId(argv.id as string);
            const operation = argv.operation as string;

            if (operation === "get") {
              await runReadCommand(format, (ctx) =>
                handleTicketMetaGet(id, argv.path as string | undefined, ctx),
              );
              return;
            }

            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }

            try {
              const path = argv.path as string | undefined;
              if (!path) {
                throw new CliValidationError("invalid_input", "Metadata path is required");
              }
              const rawValue = argv.value as string | undefined;
              if (operation === "set" && rawValue === undefined) {
                throw new CliValidationError("invalid_input", "Metadata value is required for set");
              }
              const result = operation === "set"
                ? await runBoardWrite(argv, format, async () => handleTicketMetaSet(
                  id,
                  path,
                  parseMetadataValue(rawValue!),
                  format,
                  root,
                ))
                : await runBoardWrite(argv, format, async () => handleTicketMetaUnset(id, path, format, root));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "move <id>",
          "Move a ticket relative to another (fractional rank)",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Ticket ID to move" })
                .option("after", { type: "string", describe: "Place after this ticket" })
                .option("before", { type: "string", describe: "Place before this ticket" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseTicketId(argv.id as string);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const { handleTicketMove } = await import("./commands/move.js");
              const result = await runBoardWrite(argv, format, async () => handleTicketMove(id, root, {
                after: argv.after as string | undefined,
                before: argv.before as string | undefined,
                format: format as "md" | "json",
              }));
              writeOutput(result.output, format);
              if (result.exitCode) process.exitCode = result.exitCode;
            } catch (err: unknown) {
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "delete <id>",
          "Delete a ticket",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Ticket ID (e.g. T-001)",
                })
                .option("force", {
                  type: "boolean",
                  default: false,
                  describe: "Force delete even with integrity issues",
                })
                .option("hard", {
                  type: "boolean",
                  default: false,
                  describe: "Force physical removal (skip soft delete in team mode)",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseTicketId(argv.id as string);
            const force = argv.force as boolean;
            const hard = argv.hard as boolean;
            const { resolveAndNormalizeTicketRef } = await import("../core/ref-normalization.js");
            await runDeleteCommand(argv, format, force, async (ctx) => {
              const resolvedId = resolveAndNormalizeTicketRef(ctx.state, id);
              const ticket = ctx.state.ticketByID(resolvedId);
              return handleTicketDelete(resolvedId, force, format, ctx.root, hard, ticket?.displayId ?? resolvedId);
            });
          },
        )
        .command(
          "unclaim <id>",
          "Remove claim from a ticket",
          (y: Argv) => addCommitOption(((y2) => addFormatOption(
            y2.positional("id", { type: "string", demandOption: true, describe: "Ticket ID" }),
          ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseTicketId(argv.id as string);
            const orchRoot = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!orchRoot) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            const eff = resolveRootWithNode(orchRoot, undefined, true, format);
            if (!eff.ok) {
              writeOutput(eff.output, format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleTicketUnclaim(id, format, eff.root));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "start <id>",
          "Claim a ticket and set status to inprogress",
          (y: Argv) => addCommitOption(((y2) => addFormatOption(
            y2.positional("id", { type: "string", demandOption: true, describe: "Ticket ID" })
              .option("force", { type: "boolean", default: false, describe: "Take over a teammate's claim without a warning (claims are advisory; start never hard-blocks)" }),
          ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseTicketId(argv.id as string);
            const force = argv.force as boolean | undefined;
            const orchRoot = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!orchRoot) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            const eff = resolveRootWithNode(orchRoot, undefined, true, format);
            if (!eff.ok) {
              writeOutput(eff.output, format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleTicketStart(id, format, eff.root, force));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .demandCommand(
          1,
          "Specify a ticket subcommand: list, get, next, blocked, create, update, meta, delete, start, unclaim",
        )
        .strict(),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// triage (T-486 U3)
// ---------------------------------------------------------------------------

export function registerTriageCommand(yargs: Argv): Argv {
  return yargs.command(
    "triage",
    "Select issues in bulk and print the whole matched set",
    (y: Argv) =>
      addFormatOption(
        arrayOptions(y
          .option("older-than", { type: "number", describe: "Discovered more than this many days ago" })
          .option("orphan", { type: "boolean", describe: "No related tickets" })
          .option("unphased", { type: "boolean", describe: "No phase" })
          .option("disposition", { type: "string", describe: "Disposition value, or none" })
          .option("title-matches", { type: "string", describe: "Title pattern (case-insensitive, at most 256 characters)" })
          .option("resolution-matches", { type: "string", describe: "Resolution pattern (case-insensitive, at most 256 characters)" })
          .option("resolve", { type: "boolean", describe: "Resolve every writable match (needs --reason)" })
          .option("reason", { type: "string", describe: "Why, recorded on every issue written" })
          .option("kind", { type: "string", describe: "Resolution kind for --resolve: wontfix, superseded or not_reproducible" })
          .option("set-disposition", { type: "string", describe: "Disposition to set (with --reason and --ref), or none" })
          .option("ref", { type: "string", describe: "Where the disposition was decided" })
          .option("relate", { type: "string", describe: "Ticket to add to relatedTickets" })
          .option("set-phase", { type: "string", describe: "Phase to set, or none" })
          .option("set-resolution-kind", { type: "string", describe: "Resolution kind to bind on resolved issues" })
          .option("apply", { type: "boolean", describe: "Write the action to every writable match, all or nothing" })
          .option("force", { type: "boolean", describe: "With --apply, allow more than 50 writes" }),
        {
          severity: { ...SPLIT_LIST, describe: "Severities (any of)" },
          component: { ...SPLIT_LIST, describe: "Components (any of)" },
          status: { ...SPLIT_LIST, describe: "Statuses (any of; default open)" },
          ids: { ...SPLIT_LIST, describe: "Issue ids (any of)" },
        },
      )),
    async (argv) => {
      const format = parseOutputFormat(argv.format as string);
      const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
      if (!root) {
        writeOutput(formatError("not_found", "No .story/ project found.", format), format);
        process.exitCode = ExitCode.USER_ERROR;
        return;
      }
      try {
        const { handleTriage } = await import("./commands/triage.js");
        const result = await handleTriage({
          olderThan: argv["older-than"] as number | undefined,
          severity: argv.severity as string[] | undefined,
          component: argv.component as string[] | undefined,
          status: argv.status as string[] | undefined,
          orphan: argv.orphan as boolean | undefined,
          unphased: argv.unphased as boolean | undefined,
          disposition: argv.disposition as string | undefined,
          titleMatches: argv["title-matches"] as string | undefined,
          resolutionMatches: argv["resolution-matches"] as string | undefined,
          ids: argv.ids as string[] | undefined,
          resolve: argv.resolve as boolean | undefined,
          reason: argv.reason as string | undefined,
          kind: argv.kind as string | undefined,
          setDisposition: argv["set-disposition"] as string | undefined,
          ref: argv.ref as string | undefined,
          relate: argv.relate as string | undefined,
          setPhase: argv["set-phase"] as string | undefined,
          setResolutionKind: argv["set-resolution-kind"] as string | undefined,
          apply: argv.apply as boolean | undefined,
          force: argv.force as boolean | undefined,
        }, format, root);
        writeOutput(applyHandlerWarnings(result.output, format, result.warnings ?? []), format);
        process.exitCode = result.exitCode ?? ExitCode.OK;
      } catch (err: unknown) {
        const { ProjectLoaderError } = await import("../core/errors.js");
        if (err instanceof CliValidationError || err instanceof ProjectLoaderError) {
          writeOutput(formatError(err.code, err.message, format), format);
          process.exitCode = ExitCode.USER_ERROR;
          return;
        }
        writeOutput(formatError("io_error", err instanceof Error ? err.message : String(err), format), format);
        process.exitCode = ExitCode.USER_ERROR;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// issue
// ---------------------------------------------------------------------------

export function registerIssueCommand(yargs: Argv): Argv {
  return yargs.command(
    "issue",
    "Issue operations",
    (y) =>
      y
        .command(
          "list",
          "List issues",
          (y2) =>
            addFormatOption(
              y2
                .option("status", {
                  type: "string",
                  describe: "Filter by status",
                })
                .option("severity", {
                  type: "string",
                  describe: "Filter by severity",
                })
                .option("component", {
                  type: "string",
                  describe: "Filter by component",
                })
                .option("phase", {
                  type: "string",
                  describe: "Filter by phase",
                })
                .option("disposition", {
                  type: "string",
                  describe: "Filter by disposition, or none",
                })
                .option("actionable", {
                  type: "boolean",
                  describe: "Only issues with no non-actionable disposition",
                  conflicts: "non-actionable",
                })
                .option("non-actionable", {
                  type: "boolean",
                  describe: "Only issues with a non-actionable disposition",
                })
                .option("resolution-kind", {
                  type: "string",
                  describe: "Filter by effective resolution kind",
                })
                .option("priority", {
                  type: "string",
                  describe: "Filter by priority (p0-p3; p2 includes issues with none set)",
                })
                .option("waiting-on", {
                  type: "string",
                  describe: "Filter by who the issue waits on (owner, external, none; none includes unset)",
                })
                .option("possible-duplicates", {
                  type: "boolean",
                  describe: "Only open issues filed beside possible duplicates (ISS-1509)",
                }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const actionable = argv.actionable === true ? true : argv["non-actionable"] === true ? false : undefined;
            await runReadCommand(format, (ctx) =>
              handleIssueList(
                {
                  status: argv.status as string | undefined,
                  severity: argv.severity as string | undefined,
                  component: argv.component as string | undefined,
                  phase: argv.phase as string | undefined,
                  disposition: argv.disposition as string | undefined,
                  actionable,
                  resolutionKind: argv["resolution-kind"] as string | undefined,
                  priority: argv.priority as string | undefined,
                  waitingOn: argv["waiting-on"] as string | undefined,
                  possibleDuplicates: argv["possible-duplicates"] as boolean | undefined,
                },
                ctx,
              ),
            );
          },
        )
        .command(
          "search",
          "Possible duplicates of a finding (ISS-1431): needs --title or --finding, and --location or --components",
          (y2) =>
            addFormatOption(
              arrayOptions(
                y2
                  .option("title", { type: "string", describe: "Title of the finding" })
                  .option("finding", { type: "string", describe: "Finding text: symbol, endpoint, error" }),
                {
                  components: { ...SPLIT_LIST, describe: "Affected components" },
                  location: { ...LITERAL_DROP_BLANK, describe: "File locations" },
                },
              ),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) =>
              handleIssueSearch(
                {
                  title: argv.title as string | undefined,
                  finding: argv.finding as string | undefined,
                  location: argv.location as string[] | undefined,
                  components: argv.components as string[] | undefined,
                },
                ctx,
              ),
            );
          },
        )
        .command(
          "get <id>",
          "Get issue details",
          (y2) =>
            addFormatOption(
              y2.positional("id", {
                type: "string",
                demandOption: true,
                describe: "Issue ID (e.g. ISS-001)",
              }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseIssueId(argv.id as string);
            await runReadCommand(format, (ctx) => handleIssueGetWithGit(id, ctx));
          },
        )
        .command(
          "create",
          "Create a new issue",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(y2
                .option("title", {
                  type: "string",
                  demandOption: true,
                  describe: "Issue title",
                })
                .option("severity", {
                  type: "string",
                  demandOption: true,
                  describe: "Issue severity",
                })
                .middleware((a) => templatePrefill(a), true)
                .option("template", {
                  type: "boolean",
                  describe: "Print the filing template and exit; takes no other create option",
                })
                .option("impact", {
                  type: "string",
                  describe: "Impact description",
                })
                .option("stdin", {
                  type: "boolean",
                  describe: "Read impact from stdin",
                })
                .option("phase", {
                  type: "string",
                  describe: "Phase ID",
                })
                .option("priority", {
                  type: "string",
                  describe: "Priority, how soon: p0, p1, p2, p3 (unset reads as p2; severity is how bad)",
                })
                .option("waiting-on", {
                  type: "string",
                  describe: "Who the issue waits on: owner, external, none (none removes it)",
                })
                .option("dedupe-key", {
                  type: "string",
                  describe: "Idempotency key for reviewer or automation retries",
                })
                .option("created-by", {
                  type: "string",
                  describe: "Reviewer or agent that created the issue",
                })
                .option("force-new", {
                  type: "boolean",
                  describe: "File even if the project refuses possible duplicates (ISS-1509)",
                })
                // ISS-1482: hidden alias, read as --impact with a note.
                .option("description", { type: "string", hidden: true, describe: "Alias for --impact" })
                .conflicts("description", "stdin")
                .conflicts("impact", "stdin")
                .check((a) => checkIssueCreateArgs(a)),
              {
                components: { ...SPLIT_LIST, describe: "Affected components" },
                "related-tickets": { ...SPLIT_LIST, describe: "Related ticket IDs" },
                location: { ...LITERAL_DROP_BLANK, describe: "File locations" },
                "source-ref": {
                  ...LITERAL_KEEP_BLANK,
                  describe: "Source reference as a JSON object",
                },
                "cites-ruling": { ...SPLIT_LIST, describe: "Ruling IDs this issue cites (e.g. r-[canonical])" },
              },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            // ISS-1431: the template needs no project, no stdin and no write.
            if (argv.template === true) {
              writeOutput(format === "json" ? JSON.stringify(successEnvelope({ template: ISSUE_TEMPLATE }), null, 2) : ISSUE_TEMPLATE, format);
              return;
            }
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const aliased = applyFieldAliases("issue", { impact: argv.impact as string | undefined, description: argv.description as string | undefined });
              let impact = (aliased.args.impact as string | undefined) ?? "";
              if (argv.stdin) {
                impact = await readStdinContent();
              }
              const result = await runBoardWrite(argv, format, async () => handleIssueCreate(
                {
                  title: argv.title as string,
                  severity: argv.severity as string,
                  impact,
                  ...(aliased.notes.length > 0 && { aliasNotes: aliased.notes }),
                  components: (argv.components as string[] | undefined) ?? [],
                  relatedTickets: (argv["related-tickets"] as string[] | undefined) ?? [],
                  location: (argv.location as string[] | undefined) ?? [],
                  sourceRefs: parseIssueSourceRefs(argv["source-ref"] as string[] | undefined),
                  dedupeKey: argv["dedupe-key"] as string | undefined,
                  createdBy: argv["created-by"] as string | undefined,
                  phase: argv.phase === "" ? undefined : (argv.phase as string | undefined),
                  citesRuling: argv["cites-ruling"] as string[] | undefined,
                  priority: argv.priority as string | undefined,
                  waitingOn: argv["waiting-on"] as string | undefined,
                  forceNew: argv["force-new"] === true ? true : undefined,
                },
                format,
                root,
              ));
              writeOutput(applyHandlerWarnings(result.output, format, result.warnings ?? []), format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "update <id>",
          "Update an issue",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Issue ID (e.g. ISS-001)",
                })
                .option("status", {
                  type: "string",
                  describe: "New status",
                })
                .option("title", {
                  type: "string",
                  describe: "New title",
                })
                .option("severity", {
                  type: "string",
                  describe: "New severity",
                })
                .option("impact", {
                  type: "string",
                  describe: "New impact description",
                })
                .option("stdin", {
                  type: "boolean",
                  describe: "Read impact from stdin",
                })
                .option("resolution", {
                  type: "string",
                  describe: "Resolution description",
                })
                .option("order", {
                  type: "number",
                  describe: "New sort order",
                })
                .option("phase", {
                  type: "string",
                  describe: "New phase ID",
                })
                .choices("keep-absent", [...KEEP_ABSENT_ISSUE_FIELDS])
                .option("priority", {
                  type: "string",
                  describe: "Priority, how soon: p0, p1, p2, p3 (unset reads as p2; severity is how bad)",
                })
                .option("waiting-on", {
                  type: "string",
                  describe: "Who the issue waits on: owner, external, none (none removes it)",
                })
                .option("clear-cites-rulings", {
                  type: "boolean",
                  describe: "Clear all cited rulings",
                })
                .option("node", {
                  type: "string",
                  describe: "Node name (orchestrator only)",
                })
                .option("resolution-kind", {
                  type: "string",
                  describe: "Why the issue was closed (fixed, wontfix, duplicate, superseded, not_reproducible)",
                })
                .option("duplicate-of", {
                  type: "string",
                  describe: "Ticket or issue this one duplicates",
                })
                .option("disposition", {
                  type: "string",
                  describe: "Why this issue is not work; needs --reason and --ref",
                })
                .option("reason", {
                  type: "string",
                  describe: "Why the disposition holds",
                })
                .option("ref", {
                  type: "string",
                  describe: "Where it was decided: an item id, git sha or https URL",
                })
                .option("clear-disposition", {
                  type: "boolean",
                  describe: "Remove the disposition, its reason and ref",
                })
                // ISS-1482: hidden alias, read as --impact with a note.
                .option("description", { type: "string", hidden: true, describe: "Alias for --impact" })
                .conflicts("description", "stdin")
                .conflicts("impact", "stdin")
                .conflicts("disposition", "clear-disposition")
                .conflicts("cites-ruling", "clear-cites-rulings")
                .conflicts("add-cites-ruling", ["cites-ruling", "clear-cites-rulings"]),
              {
                components: { ...SPLIT_LIST, describe: "Affected components" },
                "related-tickets": { ...SPLIT_LIST, describe: "Related ticket IDs" },
                location: { ...LITERAL_DROP_BLANK, describe: "File locations" },
                "keep-absent": {
                  ...LITERAL_DROP_BLANK,
                  describe: "Leave this field absent when the stored issue has no such key and the value passed is empty (for the Mac app)",
                },
                "source-ref": {
                  ...LITERAL_KEEP_BLANK,
                  describe: "Replacement source ref (JSON object)",
                },
                "add-cites-ruling": { ...SPLIT_LIST, describe: "Ruling IDs added to the existing ones" },
                "cites-ruling": {
                  ...SPLIT_LIST,
                  describe: "Ruling IDs this issue cites (replaces existing)",
                  requireValue: "Use --clear-cites-rulings to clear.",
                },
              },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseIssueId(argv.id as string);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            // ISS-1429 T5: the same node targeting ticket update has.
            const eff = resolveRootWithNode(root, argv.node as string | undefined, true, format);
            if (!eff.ok) {
              writeOutput(eff.output, format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const aliased = applyFieldAliases("issue", { impact: argv.impact as string | undefined, description: argv.description as string | undefined });
              let impact = aliased.args.impact as string | undefined;
              if (argv.stdin) {
                impact = await readStdinContent();
              }
              const result = await runBoardWrite(argv, format, async () => handleIssueUpdate(
                id,
                {
                  status: argv.status as string | undefined,
                  title: argv.title as string | undefined,
                  severity: argv.severity as string | undefined,
                  impact,
                  ...(aliased.notes.length > 0 && { aliasNotes: aliased.notes }),
                  resolution:
                    argv.resolution === ""
                      ? null
                      : (argv.resolution as string | undefined),
                  components: argv.components as string[] | undefined,
                  relatedTickets: argv["related-tickets"] as string[] | undefined,
                  location: argv.location as string[] | undefined,
                  sourceRefs: parseIssueSourceRefs(argv["source-ref"] as string[] | undefined),
                  order: argv.order as number | undefined,
                  phase: argv.phase === "" ? null : argv.phase as string | undefined,
                  citesRuling: argv["cites-ruling"] as string[] | undefined,
                  addCitesRuling: argv["add-cites-ruling"] as string[] | undefined,
                  clearCitesRulings: argv["clear-cites-rulings"] as boolean | undefined,
                  resolutionKind: argv["resolution-kind"] as string | undefined,
                  duplicateOf: argv["duplicate-of"] as string | undefined,
                  disposition: argv["clear-disposition"] ? null : (argv.disposition as string | undefined),
                  dispositionReason: argv.reason as string | undefined,
                  dispositionRef: argv.ref as string | undefined,
                  priority: argv.priority as string | undefined,
                  waitingOn: argv["waiting-on"] as string | undefined,
                },
                format,
                eff.root,
                { keepAbsent: argv["keep-absent"] as KeepAbsentField[] | undefined },
              ));
              writeOutput(applyHandlerWarnings(result.output, format, result.warnings ?? []), format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "append <id>",
          "Append a dated finding to an existing issue (ISS-1509)",
          (y: Argv) => addCommitOption(addFormatOption(arrayOption(y
            .positional("id", { type: "string", demandOption: true, describe: "Issue ID (e.g. ISS-001)" })
            .option("finding", { type: "string", describe: "The finding (at most 4,000 characters)" })
            .option("stdin", { type: "boolean", describe: "Read the finding from stdin" }), "location", { ...LITERAL_DROP_BLANK, describe: "File locations (at most 20)" })
            .option("key", { type: "string", describe: "Append key: a retry with the same key and request is a no-op" })
            .option("created-by", { type: "string", describe: "Who appends" }))),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              if ((argv.finding === undefined) === (argv.stdin !== true)) {
                throw new CliValidationError("invalid_input", "Give exactly one of --finding or --stdin.");
              }
              const finding = argv.stdin === true ? await readStdinContent() : (argv.finding as string);
              const result = await runBoardWrite(argv, format, async () => handleIssueAppend(parseIssueId(argv.id as string), {
                finding,
                location: argv.location as string[] | undefined,
                appendKey: argv.key as string | undefined,
                createdBy: argv["created-by"] as string | undefined,
              }, format, root));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              writeOutput(formatError("io_error", err instanceof Error ? err.message : String(err), format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "meta <operation> <id> [path] [value]",
          "Get, set, or unset custom issue metadata",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("operation", {
                  type: "string",
                  demandOption: true,
                  choices: ["get", "set", "unset"],
                  describe: "Metadata operation",
                })
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Issue ID (e.g. ISS-001)",
                })
                .positional("path", {
                  type: "string",
                  describe: "Custom metadata path, using dot notation for nested values",
                })
                .positional("value", {
                  type: "string",
                  describe: "JSON value for set; wrap strings in quotes",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseIssueId(argv.id as string);
            const operation = argv.operation as string;

            if (operation === "get") {
              await runReadCommand(format, (ctx) =>
                handleIssueMetaGet(id, argv.path as string | undefined, ctx),
              );
              return;
            }

            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }

            try {
              const path = argv.path as string | undefined;
              if (!path) {
                throw new CliValidationError("invalid_input", "Metadata path is required");
              }
              const rawValue = argv.value as string | undefined;
              if (operation === "set" && rawValue === undefined) {
                throw new CliValidationError("invalid_input", "Metadata value is required for set");
              }
              const result = operation === "set"
                ? await runBoardWrite(argv, format, async () => handleIssueMetaSet(
                  id,
                  path,
                  parseMetadataValue(rawValue!),
                  format,
                  root,
                ))
                : await runBoardWrite(argv, format, async () => handleIssueMetaUnset(id, path, format, root));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "delete <id>",
          "Delete an issue",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Issue ID (e.g. ISS-001)",
                })
                .option("hard", {
                  type: "boolean",
                  default: false,
                  describe: "Force physical removal (skip soft delete in team mode)",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseIssueId(argv.id as string);
            const hard = argv.hard as boolean;
            const { resolveAndNormalizeIssueRef } = await import("../core/ref-normalization.js");
            await runDeleteCommand(argv, format, false, async (ctx) => {
              const resolvedId = resolveAndNormalizeIssueRef(ctx.state, id);
              const issue = ctx.state.issueByID(resolvedId);
              return handleIssueDelete(resolvedId, format, ctx.root, hard, issue?.displayId ?? resolvedId);
            });
          },
        )
        .demandCommand(
          1,
          "Specify an issue subcommand: list, get, create, update, meta, delete",
        )
        .strict(),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// phase
// ---------------------------------------------------------------------------

export function registerPhaseCommand(yargs: Argv): Argv {
  return yargs.command(
    "phase",
    "Phase operations",
    (y) =>
      y
        .command(
          "list",
          "List all phases",
          (y2) => addNodeOption(addFormatOption(y2)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const nodeName = argv.node as string | undefined;
            if (nodeName) {
              const orchRoot = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
              if (!orchRoot) { writeOutput(formatError("not_found", "No .story/ project found.", format), format); process.exitCode = ExitCode.USER_ERROR; return; }
              const eff = resolveRootWithNode(orchRoot, nodeName, false, format);
              if (!eff.ok) { writeOutput(eff.output, format); process.exitCode = ExitCode.USER_ERROR; return; }
              await runReadCommandWithRoot(format, eff.root, handlePhaseList);
            } else {
              await runReadCommand(format, handlePhaseList);
            }
          },
        )
        .command(
          "current",
          "Show current phase",
          (y2) => addFormatOption(y2),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, handlePhaseCurrent);
          },
        )
        .command(
          "tickets",
          "List tickets in a phase",
          (y2) =>
            addFormatOption(
              y2.option("phase", {
                type: "string",
                demandOption: true,
                describe: "Phase ID",
              }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const phaseId = argv.phase as string;
            await runReadCommand(format, (ctx) =>
              handlePhaseTickets(phaseId, ctx),
            );
          },
        )
        .command(
          "create",
          "Create a new phase",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .option("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Phase ID (lowercase alphanumeric with hyphens)",
                })
                .option("name", {
                  type: "string",
                  demandOption: true,
                  describe: "Phase name",
                })
                .option("label", {
                  type: "string",
                  demandOption: true,
                  describe: "Phase label (e.g. PHASE 5)",
                })
                .option("description", {
                  type: "string",
                  demandOption: true,
                  describe: "Phase description",
                })
                .option("summary", {
                  type: "string",
                  describe: "Short summary",
                })
                .option("after", {
                  type: "string",
                  describe: "Insert after this phase ID",
                })
                .option("at-start", {
                  type: "boolean",
                  default: false,
                  describe: "Insert at the beginning",
                })
                .option("node", {
                  type: "string",
                  describe: "Node name (orchestrator only)",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const orchRoot = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!orchRoot) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            const eff = resolveRootWithNode(orchRoot, argv.node as string | undefined, true, format);
            if (!eff.ok) {
              writeOutput(eff.output, format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handlePhaseCreate(
                {
                  id: argv.id as string,
                  name: argv.name as string,
                  label: argv.label as string,
                  description: argv.description as string,
                  summary: argv.summary as string | undefined,
                  after: argv.after as string | undefined,
                  atStart: argv.atStart as boolean,
                },
                format,
                eff.root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "rename <id>",
          "Rename/update phase metadata",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Phase ID",
                })
                .option("name", {
                  type: "string",
                  describe: "New name",
                })
                .option("label", {
                  type: "string",
                  describe: "New label",
                })
                .option("description", {
                  type: "string",
                  describe: "New description",
                })
                .option("summary", {
                  type: "string",
                  describe: "New summary",
                })
                .option("goal-date", {
                  type: "string",
                  describe: "Goal date YYYY-MM-DD (\"\" clears)",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = argv.id as string;
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handlePhaseRename(
                id,
                {
                  name: argv.name as string | undefined,
                  label: argv.label as string | undefined,
                  description: argv.description as string | undefined,
                  summary: argv.summary as string | undefined,
                  goalDate: argv["goal-date"] as string | undefined,
                },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "move <id>",
          "Move a phase to a new position",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Phase ID to move",
                })
                .option("after", {
                  type: "string",
                  describe: "Place after this phase ID",
                })
                .option("at-start", {
                  type: "boolean",
                  default: false,
                  describe: "Move to the beginning",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = argv.id as string;
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handlePhaseMove(
                id,
                {
                  after: argv.after as string | undefined,
                  atStart: argv.atStart as boolean,
                },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "delete <id>",
          "Delete a phase",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Phase ID to delete",
                })
                .option("reassign", {
                  type: "string",
                  describe: "Move tickets/issues to this phase",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = argv.id as string;
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError(
                  "not_found",
                  "No .story/ project found.",
                  format,
                ),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handlePhaseDelete(
                id,
                argv.reassign as string | undefined,
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import(
                "../core/errors.js"
              );
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message =
                err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .demandCommand(
          1,
          "Specify a phase subcommand: list, current, tickets, create, rename, move, delete",
        )
        .strict(),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// snapshot
// ---------------------------------------------------------------------------

export function registerSnapshotCommand(yargs: Argv): Argv {
  return yargs.command(
    "snapshot",
    "Save current project state for session diffs",
    (y: Argv) => addCommitOption(((y) =>
      addFormatOption(
        y.option("quiet", {
          type: "boolean",
          default: false,
          describe: "Suppress output (for hook usage)",
        }),
      ))(y)),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const quiet = argv.quiet as boolean;
      const root = (
        await import("../core/project-root-discovery.js")
      ).discoverProjectRoot();
      if (!root) {
        if (quiet) {
          process.stderr.write("No .story/ project found.\n");
          process.exitCode = ExitCode.USER_ERROR;
          return;
        }
        writeOutput(
          formatError("not_found", "No .story/ project found.", format),
          format,
        );
        process.exitCode = ExitCode.USER_ERROR;
        return;
      }
      try {
        const result = await runBoardWrite(argv, format, async () => handleSnapshot(root, format, { quiet }));
        if (!quiet && result.output) {
          writeOutput(result.output, format);
        }
        process.exitCode = result.exitCode ?? ExitCode.OK;
      } catch (err: unknown) {
        if (quiet) {
          const message = err instanceof Error ? err.message : String(err);
          process.stderr.write(message + "\n");
          process.exitCode = ExitCode.USER_ERROR;
          return;
        }
        if (err instanceof CliValidationError) {
          writeOutput(formatError(err.code, err.message, format), format);
          process.exitCode = ExitCode.USER_ERROR;
          return;
        }
        const { ProjectLoaderError } = await import("../core/errors.js");
        if (err instanceof ProjectLoaderError) {
          writeOutput(formatError(err.code, err.message, format), format);
          process.exitCode = ExitCode.USER_ERROR;
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        writeOutput(formatError("io_error", message, format), format);
        process.exitCode = ExitCode.USER_ERROR;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// recap
// ---------------------------------------------------------------------------

export function registerRecapCommand(yargs: Argv): Argv {
  return yargs.command(
    "recap",
    "Session diff -- changes since last snapshot + suggested actions",
    (y) => addFormatOption(y),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      await runReadCommand(format, handleRecap);
    },
  );
}

// ---------------------------------------------------------------------------
// watch (ISS-1434): read-only, the project root is discovered without loading
// ---------------------------------------------------------------------------

export function registerWatchCommand(yargs: Argv): Argv {
  return yargs.command(
    "watch",
    "What changed in a window: records, landings, silent seats, owner-owed",
    (y) =>
      addFormatOption(
        y.option("since", { type: "string", demandOption: true, describe: "Window start: an ISO time or a duration such as 2h or 1d" })
          .option("until", { type: "string", describe: "Window end (default: now)" })
          .option("node", { type: "string", describe: "A federation node, \".\" for this board, or \"all\" (orchestrator only)" }),
      ),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
      if (!root) { writeOutput(formatError("not_found", "No .story/ project found. Run `storybloq init` first.", format), format); process.exitCode = ExitCode.USER_ERROR; return; }
      const { runWatch, renderWatch } = await import("./commands/watch.js");
      const out = renderWatch(await runWatch(root, { since: argv.since as string, until: argv.until as string | undefined, node: argv.node as string | undefined }), format);
      writeOutput(out.text, format);
      if (out.isError) process.exitCode = ExitCode.USER_ERROR;
    },
  );
}

// ---------------------------------------------------------------------------
// review-stats
// ---------------------------------------------------------------------------

export function registerReviewStatsCommand(yargs: Argv): Argv {
  return yargs.command(
    "review-stats",
    "Review efficiency metrics over review verdict artifacts",
    (y) =>
      addFormatOption(
        y.option("fleet", {
          type: "string",
          describe:
            "Scan every .story/ root under this directory. Root-level results are "
            + "authoritative; the cross-root figure is a sum of root observations "
            + "that may include duplicates, not unique fleet activity",
        }).option("open-window", {
          type: "boolean",
          describe:
            "T-495: open the review-contract measurement window. Records the current "
            + "REVIEW.md hash as the week's baseline. Refuses if a window is already "
            + "open; a window cannot be re-based once opened",
        }).option("close-window", {
          type: "boolean",
          describe:
            "T-495: close the measurement window, recording the three divergence "
            + "observations. Refuses before seven days have elapsed, refuses to "
            + "re-close, and refuses below the twenty-round population floor",
        }).option("contract", {
          type: "boolean",
          describe:
            "T-495: print the review-contract population and its verdict. The verdict "
            + "is three threshold lines and is never an authorisation",
        }),
      ),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      // `--open-window` WRITES, but it writes `.story/config.json` under the
      // project lock taken inside `openContractWindow`, not through the ledger
      // mutation path (config is not a ledger item and has no merge driver).
      // The read path is still correct for reaching the handler; the lock and
      // the atomic replace are where the safety lives.
      await runReadCommand(format, (ctx) =>
        handleReviewStats(
          {
            ...(argv.fleet === undefined ? {} : { fleet: String(argv.fleet) }),
            ...(argv["open-window"] === true ? { openWindow: true } : {}),
            ...(argv["close-window"] === true ? { closeWindow: true } : {}),
            ...(argv.contract === true ? { contract: true } : {}),
          },
          ctx,
        ),
      );
    },
  );
}

// ---------------------------------------------------------------------------
// export
// ---------------------------------------------------------------------------

export function registerExportCommand(yargs: Argv): Argv {
  return yargs.command(
    "export",
    "Self-contained project document for sharing",
    (y) =>
      addFormatOption(
        y
          .option("phase", {
            type: "string",
            describe: "Export a single phase by ID",
          })
          .option("all", {
            type: "boolean",
            describe: "Export entire project",
          })
          .conflicts("phase", "all")
          .check((argv) => {
            if (!argv.phase && !argv.all) {
              throw new Error(
                "Specify either --phase <id> or --all",
              );
            }
            return true;
          }),
      ),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const mode = argv.all ? "all" : "phase";
      const phaseId = (argv.phase as string | undefined) ?? null;
      await runReadCommand(format, (ctx) =>
        handleExport(ctx, mode as "all" | "phase", phaseId),
      );
    },
  );
}

// ---------------------------------------------------------------------------
// reference
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// note
// ---------------------------------------------------------------------------

export function registerNoteCommand(yargs: Argv): Argv {
  return yargs.command(
    "note",
    "Manage notes",
    (y) =>
      y
        .command(
          "list",
          "List notes",
          (y2) =>
            addFormatOption(
              y2
                .option("status", {
                  type: "string",
                  choices: ["active", "archived"],
                  describe: "Filter by status",
                })
                .option("tag", {
                  type: "string",
                  describe: "Filter by tag",
                }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) =>
              handleNoteList(
                {
                  status: argv.status as string | undefined,
                  tag: argv.tag as string | undefined,
                },
                ctx,
              ),
            );
          },
        )
        .command(
          "get <id>",
          "Get a note",
          (y2) =>
            addFormatOption(
              y2.positional("id", {
                type: "string",
                demandOption: true,
                describe: "Note ID (e.g. N-001)",
              }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseNoteId(argv.id as string);
            await runReadCommand(format, (ctx) => handleNoteGet(id, ctx));
          },
        )
        .command(
          "create",
          "Create a note",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(y2
                .option("content", {
                  type: "string",
                  describe: "Note content",
                })
                .option("title", {
                  type: "string",
                  describe: "Note title",
                })
                .option("stdin", {
                  type: "boolean",
                  describe: "Read content from stdin",
                })
                .conflicts("content", "stdin")
                .check((argv) => {
                  if (!argv.content && !argv.stdin) {
                    throw new Error(
                      "Specify either --content or --stdin",
                    );
                  }
                  return true;
                }),
              { tags: { ...SPLIT_LIST, describe: "Tags for the note" } },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError("not_found", "No .story/ project found.", format),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }

            try {
              let content: string;
              if (argv.stdin) {
                content = await readStdinContent();
              } else {
                content = argv.content as string;
              }
              const result = await runBoardWrite(argv, format, async () => handleNoteCreate(
                {
                  content,
                  title: argv.title as string | undefined ?? null,
                  tags: argv.tags as string[] | undefined,
                },
                format,
                root,
              ));
              writeOutput(applyHandlerWarnings(result.output, format, result.warnings ?? []), format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "update <id>",
          "Update a note",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Note ID (e.g. N-001)",
                })
                .option("content", {
                  type: "string",
                  describe: "New content: replaces the text, unless --append (or --mode append) is given",
                })
                .option("title", {
                  type: "string",
                  describe: "New title",
                })
                .option("clear-tags", {
                  type: "boolean",
                  describe: "Clear all tags",
                })
                .option("status", {
                  type: "string",
                  choices: ["active", "archived"],
                  describe: "New status",
                })
                .option("stdin", {
                  type: "boolean",
                  describe: "Read content from stdin",
                })
                .option("append", {
                  type: "boolean",
                  describe: "Add the content after a blank line; same as --mode append",
                })
                .option("mode", {
                  type: "string",
                  choices: ["replace", "append"],
                  describe: "replace (default) or append after a blank line",
                })
                .option("confirm-replace", {
                  type: "boolean",
                  describe: "Allow shrinking a 1000+ char note below 20%",
                })
                .conflicts("content", "stdin")
                .conflicts("tags", "clear-tags"),
              {
                tags: {
                  ...SPLIT_LIST,
                  describe: "New tags (replaces existing)",
                  requireValue: "Use --clear-tags to clear tags.",
                },
              },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseNoteId(argv.id as string);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError("not_found", "No .story/ project found.", format),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }

            let content: string | undefined;
            if (argv.stdin) {
              content = await readStdinContent();
            } else {
              content = argv.content as string | undefined;
            }

            try {
              // ISS-1539: one spelling of append, refused beside its opposite.
              if (argv.append && argv.mode === "replace") {
                throw new CliValidationError("invalid_input", "Pass either --append (add to the note) or --mode replace (replace its text), not both");
              }
              const result = await runBoardWrite(argv, format, async () => handleNoteUpdate(
                id,
                {
                  content,
                  title: argv.title === ""
                    ? null
                    : (argv.title as string | undefined),
                  tags: argv.tags as string[] | undefined,
                  clearTags: argv["clear-tags"] as boolean,
                  status: argv.status as string | undefined,
                  mode: argv.append ? "append" : (argv.mode as "replace" | "append" | undefined),
                  confirmReplace: argv["confirm-replace"] as boolean | undefined,
                },
                format,
                root,
                { confirm: "--confirm-replace", append: "--append (or --mode append)" },
              ));
              writeOutput(applyHandlerWarnings(result.output, format, result.warnings ?? []), format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "delete <id>",
          "Delete a note",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Note ID (e.g. N-001)",
                })
                .option("hard", {
                  type: "boolean",
                  default: false,
                  describe: "Force physical removal (skip soft delete in team mode)",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseNoteId(argv.id as string);
            const hard = argv.hard as boolean;
            const { resolveAndNormalizeNoteRef } = await import("../core/ref-normalization.js");
            await runDeleteCommand(argv, format, false, async (ctx) => {
              const resolvedId = resolveAndNormalizeNoteRef(ctx.state, id);
              const note = ctx.state.noteByID(resolvedId);
              return handleNoteDelete(resolvedId, format, ctx.root, hard, note?.displayId ?? resolvedId);
            });
          },
        )
        .demandCommand(
          1,
          "Specify a note subcommand: list, get, create, update, delete",
        )
        .strict(),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// arrangement (T-473)
// ---------------------------------------------------------------------------

/**
 * ISS-1191: the root discovery, format parsing and error classification the
 * capacity-maintenance subcommands share with every other arrangement
 * subcommand, factored out rather than pasted a third and fourth time.
 */
async function runArrangementMaintenance(
  argv: { format?: string } & BoardWriteArgv,
  run: (format: ReturnType<typeof parseOutputFormat>, root: string) => Promise<{ output: string; exitCode?: number }>,
): Promise<void> {
  const format = parseOutputFormat(argv.format as string);
  const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
  if (!root) {
    writeOutput(formatError("not_found", "No .story/ project found.", format), format);
    process.exitCode = ExitCode.USER_ERROR;
    return;
  }
  try {
    const result = await runBoardWrite(argv, format, () => run(format, root));
    writeOutput(result.output, format);
    process.exitCode = result.exitCode ?? ExitCode.OK;
  } catch (err: unknown) {
    if (err instanceof CliValidationError) {
      writeOutput(formatError(err.code, err.message, format), format);
      process.exitCode = ExitCode.USER_ERROR;
      return;
    }
    const { ProjectLoaderError } = await import("../core/errors.js");
    if (err instanceof ProjectLoaderError) {
      writeOutput(formatError(err.code, err.message, format), format);
      process.exitCode = ExitCode.USER_ERROR;
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    writeOutput(formatError("io_error", message, format), format);
    process.exitCode = ExitCode.USER_ERROR;
  }
}

/**
 * ISS-1078 ([R1-FIX 8]): parses the `key=value,key=value,...` fields of one
 * `--party` entry, tolerating a comma INSIDE a value when the value is
 * double-quoted (`modelTier="opus, fallback sonnet"`). Grammar:
 *
 * - A value may be wrapped in `"..."`; its closing quote must be immediately
 *   followed by `,` or end-of-string (anything else after the close-quote is
 *   refused as malformed, never silently truncated).
 * - Inside quotes, `\"` is a literal quote and `\\` is a literal backslash;
 *   no other backslash escape is recognized (refused by name).
 * - An unquoted value may not contain a comma (unchanged from before this
 *   fix) but may contain a raw `"` or `\` literally -- every existing
 *   unquoted spec still parses byte-for-byte identically.
 * - An unterminated quote is refused by name, never treated as an unquoted
 *   value containing a literal quote character.
 *
 * `--party` is a single CLI argument, so a value containing a comma needs
 * BOTH this quoting AND the shell's own quoting to survive argv splitting,
 * e.g. `--party 'role=pen,client=codex,identityAnchor=session-1,modelTier="opus, fallback sonnet"'`
 * (outer single-quotes are the shell's job, inner double-quotes are this
 * parser's job) -- stated in the `--party` help text with this exact example.
 */
function parsePartyFields(spec: string): Record<string, string> {
  const fields: Record<string, string> = {};
  const n = spec.length;
  let i = 0;
  // `more` tracks whether a comma was actually consumed as a separator, so a
  // TRAILING comma (nothing after it) still forces one more iteration that
  // hits the `eq === -1` malformed check below -- matching the pre-fix
  // `spec.split(",")` behavior, which produced a trailing empty segment and
  // threw the same error. Ending cleanly at end-of-string (no trailing
  // comma) does NOT force another iteration.
  let more = true;
  while (more) {
    more = false;
    const eq = spec.indexOf("=", i);
    // A key never contains a comma, so a comma appearing BEFORE the next `=`
    // means the fragment between `i` and that comma has no `=` at all --
    // malformed, e.g. a stray `junk` between two valid `key=value` pairs.
    // Without this check, `indexOf("=", i)` would search PAST that comma and
    // silently absorb the garbage fragment into the next field's key (fixed
    // post-gate-1, codex round 1: this is what the un-narrowed scan did).
    const commaBeforeEq = spec.indexOf(",", i);
    if (eq === -1 || (commaBeforeEq !== -1 && commaBeforeEq < eq)) {
      const badFragment = commaBeforeEq !== -1 ? spec.slice(i, commaBeforeEq) : spec.slice(i);
      throw new CliValidationError(
        "invalid_input",
        `Malformed --party entry (expected key=value pairs): "${spec}"` +
        (badFragment.length > 0 ? ` (offending fragment: "${badFragment}")` : " (trailing comma with no following field)"),
      );
    }
    const key = spec.slice(i, eq).trim();
    let cursor = eq + 1;
    let value: string;
    if (spec[cursor] === "\"") {
      let out = "";
      let j = cursor + 1;
      let closed = false;
      while (j < n) {
        const ch = spec[j];
        if (ch === "\\") {
          const next = spec[j + 1];
          if (next === "\"" || next === "\\") {
            out += next;
            j += 2;
            continue;
          }
          throw new CliValidationError(
            "invalid_input",
            `Malformed --party entry: invalid escape "\\${next ?? ""}" in "${spec}" (only \\" and \\\\ are recognized)`,
          );
        }
        if (ch === "\"") {
          closed = true;
          j += 1;
          break;
        }
        out += ch;
        j += 1;
      }
      if (!closed) {
        throw new CliValidationError("invalid_input", `Malformed --party entry: unterminated quote in "${spec}"`);
      }
      if (j < n && spec[j] !== ",") {
        throw new CliValidationError(
          "invalid_input",
          `Malformed --party entry: unexpected characters after closing quote in "${spec}"`,
        );
      }
      value = out;
      if (j < n) {
        cursor = j + 1;
        more = true;
      } else {
        cursor = j;
      }
    } else {
      const comma = spec.indexOf(",", cursor);
      if (comma === -1) {
        value = spec.slice(cursor).trim();
        cursor = n;
      } else {
        value = spec.slice(cursor, comma).trim();
        cursor = comma + 1;
        more = true;
      }
    }
    fields[key] = value;
    i = cursor;
  }
  return fields;
}

/**
 * Parses one `--party role=pen,client=codex,identityAnchor=abc123` entry.
 * Exported for direct parser-level testing (ISS-1078) -- the argv-level CLI
 * integration test in arrangement-party-spec.test.ts covers the full
 * shell-quoting-plus-parser-quoting path separately.
 */
export function parsePartySpec(spec: string): ArrangementParty {
  const fields = parsePartyFields(spec);
  const { role, client, identityAnchor, modelTier } = fields;
  if (!role || !ARRANGEMENT_ROLES.includes(role as (typeof ARRANGEMENT_ROLES)[number])) {
    throw new CliValidationError("invalid_input", `--party role must be one of ${ARRANGEMENT_ROLES.join(", ")}: "${spec}"`);
  }
  if (client !== "claude" && client !== "codex") {
    throw new CliValidationError("invalid_input", `--party client must be "claude" or "codex": "${spec}"`);
  }
  if (!identityAnchor) {
    throw new CliValidationError("invalid_input", `--party identityAnchor is required: "${spec}"`);
  }
  return {
    role: role as (typeof ARRANGEMENT_ROLES)[number],
    client,
    identityAnchor,
    ...(modelTier !== undefined && { modelTier }),
  };
}

/** N-131 / T-530: `storybloq duet spawn`, the pen starts a visible worker session that handshakes by itself. */
export function registerDuetCommand(yargs: Argv): Argv {
  return yargs.command(
    "duet",
    "Duet-mode worker sessions",
    (y) =>
      y
        .command(
          "spawn",
          "Start a worker session in a new terminal window with its arrangement created and its handshake armed (the OS opens it; nothing else is required)",
          (y2) => arrayOption(
            addFormatOption(y2
              .option("name", { type: "string", describe: "Worker session name; the address the pen messages (required unless --recover)" })
              .option("pen", { type: "string", describe: "This session's own name, which the worker replies to (required unless --recover). Starts with an ASCII letter or digit; ASCII letters, digits, . _ - only; at most 64 characters; unique among the sessions on this machine. In Claude Code, run /rename <name> first, then pass that name." })
              .option("arrangement", { type: "string", choices: ["auto", "none"], describe: "auto (default for a Claude pen with a task id): create the arrangement, start coordination and put the nonce in the role; none: manual handshake" })
              .option("model", { type: "string", describe: "Model id or alias for `claude --model`; omitted: opus, the hands tier, and the output says it was the default" })
              .option("dir", { type: "string", describe: "Directory the worker starts in (default: this project); a federation node checkout, or a worktree with no .story, whose /story then loads this board" })
              .option("role", { type: "string", describe: "Role file to use instead of the generated default (the handshake section is appended when an arrangement is created)" })
              .option("permission-mode", { type: "string", describe: "claude --permission-mode for the worker; omitted: auto, or bypassPermissions when the pen itself runs in bypass" })
              .option("terminal", { type: "string", describe: "macOS: open with this terminal app instead of the default handler" })
              .option("auto-load", { type: "boolean", default: true, describe: "Start the window with /story as its first prompt; --no-auto-load leaves the prompt empty" })
              .option("pen-task-id", { type: "string", describe: "The pen's client task id when the environment does not carry it (CLAUDE_CODE_SESSION_ID)" })
              .option("continue", { type: "string", describe: "A replacement worker: continue this handover line on the worker's board (a file name from `storybloq handover lines`)" })
              .option("print", { type: "boolean", default: false, describe: "Print the command and the role it would write; creates nothing and writes nothing" })
              .option("recover", { type: "boolean", default: false, describe: "List interrupted spawns under .story/spawn/ with their reconciled state; launches nothing" })
              .option("open-line", { type: "string", describe: "With --recover: finish the worker's handover line for this worker task id; launches nothing" })
              .check((argv) => {
                if (argv.recover) return true;
                // ISS-1535: an explicit `--pen ""` is a value, so it reaches the pen-name check and its rename step.
                if (!argv.name || argv.pen === undefined) throw new CliValidationError("invalid_input", "--name and --pen are required (or pass --recover to list interrupted spawns)");
                return true;
              })),
            "bounds",
            { ...SPLIT_LIST, describe: "Ticket/issue refs the arrangement covers (repeatable); required for the automatic handshake" },
          ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            try {
              const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
              if (!root) throw new CliValidationError("not_found", "No .story/ project found.");
              const { handleDuetSpawn } = await import("./commands/duet-spawn.js");
              const result = await handleDuetSpawn({
                name: argv.name as string | undefined,
                pen: argv.pen as string | undefined,
                model: argv.model as string | undefined,
                dir: argv.dir as string | undefined,
                role: argv.role as string | undefined,
                permissionMode: argv["permission-mode"] as string | undefined,
                terminal: argv.terminal as string | undefined,
                print: argv.print as boolean,
                arrangement: argv.arrangement as "auto" | "none" | undefined,
                bounds: argv.bounds as string[] | undefined,
                autoLoad: argv["auto-load"] as boolean,
                penTaskId: argv["pen-task-id"] as string | undefined,
                recover: argv.recover as boolean,
                openLine: argv["open-line"] as string | undefined,
                continue: argv.continue as string | undefined,
              }, format, root);
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (error) {
              const code = error instanceof CliValidationError ? error.code : "io_error";
              writeOutput(formatError(code, error instanceof Error ? error.message : String(error), format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .demandCommand(1, "Specify a duet subcommand"),
    () => {},
  );
}

export function registerArrangementCommand(yargs: Argv): Argv {
  return yargs.command(
    "arrangement",
    "Manage duet-mode arrangements",
    (y) =>
      y
        .command(
          "coordinate <id>",
          "Record a pen-owned duet coordination operation",
          (y: Argv) => addCommitOption(((y2) => addFormatOption(y2
            .positional("id", { type: "string", demandOption: true })
            .option("json", { type: "string", demandOption: true, describe: "Typed start/receipt/assign/update/recover operation including expectedSessionId and expectedRevision" })
            .option("client-task-id", { type: "string", describe: "Explicit caller task identity" })))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            try {
              const input = parseDuetOperation(argv.id as string, argv.json as string, argv["client-task-id"] as string | undefined);
              const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
              if (!root) throw new CliValidationError("not_found", "No .story/ project found.");
              const result = await runBoardWrite(argv, format, async () => handleDuetCoordinate(input, format, root));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (error) {
              const { ProjectLoaderError } = await import("../core/errors.js");
              const code = error instanceof CliValidationError || error instanceof ProjectLoaderError ? error.code : "io_error";
              writeOutput(formatError(code, error instanceof Error ? error.message : String(error), format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "list",
          "List arrangements",
          (y2) =>
            addFormatOption(
              y2.option("lifecycle", {
                type: "string",
                choices: ARRANGEMENT_LIFECYCLE,
                describe: "Filter by lifecycle",
              }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) =>
              handleArrangementList({ lifecycle: argv.lifecycle as string | undefined }, ctx),
            );
          },
        )
        .command(
          "get <id>",
          "Get an arrangement",
          (y2) =>
            addFormatOption(
              y2.positional("id", {
                type: "string",
                demandOption: true,
                describe: "Arrangement ID (e.g. a-[canonical])",
              }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) => handleArrangementGet(argv.id as string, ctx));
          },
        )
        .command(
          "create",
          "Create a new arrangement",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(
                y2
                  .option("unreachability-irreversible", {
                    type: "string",
                    choices: ["hold", "escalate"],
                    demandOption: true,
                    describe: "What to do on irreversible work when the arrangement is unreachable",
                  })
                  .option("unreachability-reversible", {
                    type: "string",
                    choices: ["hold", "escalate", "proceed"],
                    describe: "What to do on reversible work when the arrangement is unreachable",
                  }),
                {
                  // Atomic ticket/issue refs -- a comma can never be part of one.
                  bounds: { ...SPLIT_LIST, describe: "Ticket/issue refs this arrangement covers (repeatable)" },
                  // "role=pen,client=claude,identityAnchor=..." -- the comma is
                  // the field separator WITHIN one value, so it must never be
                  // split by this layer; parsePartySpec below does its own
                  // splitting per entry.
                  party: {
                    ...LITERAL_KEEP_BLANK,
                    describe:
                      "role=pen|worker,client=claude|codex,identityAnchor=... (repeatable). " +
                      "A value containing a comma must be double-quoted, e.g. modelTier=\"opus, fallback sonnet\" " +
                      "(\\\" and \\\\ are the only recognized escapes inside quotes; identityAnchor's own format " +
                      "never contains a comma, so quoting mainly matters for free-text fields like modelTier). " +
                      "Since --party is a single shell argument, also quote the WHOLE entry at the shell level: " +
                      "--party 'role=pen,client=codex,identityAnchor=session-1,modelTier=\"opus, fallback sonnet\"'",
                  },
                },
              ).demandOption(["bounds", "party"]),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const parties = (argv.party as string[]).map(parsePartySpec);
              const result = await runBoardWrite(argv, format, async () => handleArrangementCreate(
                {
                  bounds: argv.bounds as string[],
                  parties,
                  onIrreversibleWork: argv["unreachability-irreversible"] as "hold" | "escalate",
                  onReversibleWork: argv["unreachability-reversible"] as "hold" | "escalate" | "proceed" | undefined,
                },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "update <id>",
          "Update an arrangement",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Arrangement ID (e.g. a-[canonical])",
                })
                .option("lifecycle", {
                  type: "string",
                  choices: ARRANGEMENT_LIFECYCLE,
                  describe: "New lifecycle",
                })
                .option("party", {
                  type: "string",
                  describe: "With --handovers: the identity anchor of exactly one party",
                })
                .option("handovers", {
                  type: "string",
                  choices: ["elsewhere", "here"],
                  describe: "That party's handovers live elsewhere (the context notice reports, never asks), or here (clears it)",
                })
                .option("where", {
                  type: "string",
                  describe: "With --handovers elsewhere: where they live, one line of 1 to 200 bytes",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleArrangementUpdate(
                argv.id as string,
                {
                  lifecycle: argv.lifecycle as string | undefined,
                  party: argv.party as string | undefined,
                  handovers: argv.handovers as string | undefined,
                  where: argv.where as string | undefined,
                },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        // ISS-1191: capacity maintenance. Both are CLI only and both are
        // pen-authorized, exactly like `coordinate`.
        .command(
          "compact <id>",
          "Compact an arrangement's coordination checkpoint (reduces resolved assignments)",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Arrangement ID (e.g. a-[canonical])" })
                .option("client-task-id", { type: "string", describe: "Caller's client task id; must match the arrangement's pen" }),
            ))(y)),
          async (argv) => {
            await runArrangementMaintenance(argv, (format, root) =>
              handleArrangementCompact(argv.id as string, { clientTaskId: argv.clientTaskId as string | undefined }, format, root),
            );
          },
        )
        .command(
          "rotate <id>",
          "Close an arrangement and carry its open work forward into a fresh successor",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Arrangement ID (e.g. a-[canonical])" })
                .option("client-task-id", { type: "string", describe: "Caller's client task id; must match the arrangement's pen" }),
            ))(y)),
          async (argv) => {
            await runArrangementMaintenance(argv, (format, root) =>
              handleArrangementRotate(argv.id as string, { clientTaskId: argv.clientTaskId as string | undefined }, format, root),
            );
          },
        )
        // ISS-1290: owner-authorized succession; an attributed claim, not
        // authentication. Liveness is read from this machine's roster only.
        .command(
          "rebind <id>",
          "Rebind one party of an arrangement into a successor (owner-authorized succession; the original is closed)",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Arrangement ID (e.g. a-[canonical])" })
                .option("role", { type: "string", choices: ["pen", "worker"] as const, demandOption: true, describe: "Which party to replace" })
                .option("to", { type: "string", demandOption: true, describe: "The new task's client task id" })
                .option("client", { type: "string", choices: ["claude", "codex"] as const, describe: "The new task's client (default: the replaced party's client)" })
                .option("evidence", { type: "string", demandOption: true, describe: "Who authorized the succession and why (recorded verbatim, at most 4000 characters)" })
                .option("client-task-id", { type: "string", describe: "Caller's client task id (recorded as recordedBy)" }),
            ))(y)),
          async (argv) => {
            await runArrangementMaintenance(argv, (format, root) =>
              handleArrangementRebind(argv.id as string, {
                role: argv.role as "pen" | "worker",
                to: argv.to as string,
                client: argv.client as "claude" | "codex" | undefined,
                evidence: argv.evidence as string,
                clientTaskId: argv.clientTaskId as string | undefined,
              }, format, root),
            );
          },
        )
        .demandCommand(1, "Specify an arrangement subcommand: list, get, create, update, compact, rotate, rebind, coordinate")
        .strict(),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// ruling (T-476)
// ---------------------------------------------------------------------------

/** T-522: the four narrative fields a ruling may carry beside its verbatim text. Labelled, never merged into the quote. */
const RULING_NARRATIVE_OPTIONS = {
  context: { type: "string", describe: "Narrative: the situation the decision answers (recorded beside the verbatim text, never inside it)" },
  alternatives: { type: "string", describe: "Narrative: what else was considered" },
  consequences: { type: "string", describe: "Narrative: what follows from the decision" },
  "reconsider-when": { type: "string", describe: "Narrative: the condition under which to revisit it" },
  "as-question": { type: "boolean", describe: "--no-as-question records text that reads as a question" },
} as const;

/** T-567: the relation to overlapping binding rulings; at most one. */
const RULING_RELATION_OPTIONS = {
  unrelated: { type: "boolean", describe: "The overlapping rulings are unrelated" },
} as const;

function relationArgs(argv: Record<string, unknown>): { extends?: string[]; unrelated?: boolean } {
  return { extends: argv.extends as string[] | undefined, unrelated: argv.unrelated as boolean | undefined };
}

function narrativeArgs(argv: Record<string, unknown>): NarrativeArgs {
  return {
    context: argv.context as string | undefined,
    alternatives: argv.alternatives as string | undefined,
    consequences: argv.consequences as string | undefined,
    reconsiderWhen: argv["reconsider-when"] as string | undefined,
    asQuestion: argv["as-question"] as boolean | undefined,
  };
}

/** Root discovery plus the ruling write handlers' shared error rendering. */
async function runRulingWrite(argv: BoardWriteArgv, format: RulingOutputFormat, fn: (root: string) => Promise<RulingCommandResult>): Promise<void> {
  const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
  if (!root) {
    writeOutput(formatError("not_found", "No .story/ project found.", format), format);
    process.exitCode = ExitCode.USER_ERROR;
    return;
  }
  try {
    const result = await runBoardWrite(argv, format, () => fn(root));
    writeOutput(result.output, format);
    process.exitCode = result.exitCode ?? ExitCode.OK;
    // T-528: a ruling write succeeded, so the projection is regenerated once.
    if (process.exitCode === ExitCode.OK) await (await import("./commands/projection.js")).refreshProjectionAfterWrite(root);
  } catch (err: unknown) {
    if (err instanceof CliValidationError) {
      writeOutput(formatError(err.code, err.message, format), format);
      process.exitCode = ExitCode.USER_ERROR;
      return;
    }
    const { ProjectLoaderError } = await import("../core/errors.js");
    if (err instanceof ProjectLoaderError) {
      writeOutput(formatError(err.code, err.message, format), format);
      process.exitCode = ExitCode.USER_ERROR;
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    writeOutput(formatError("io_error", message, format), format);
    process.exitCode = ExitCode.USER_ERROR;
  }
}

export function registerRulingCommand(yargs: Argv): Argv {
  return yargs.command(
    "ruling",
    "Manage owner-ruling attestation records",
    (y) =>
      y
        .command(
          "list",
          "List rulings",
          (y2) =>
            addFormatOption(
              y2
                .option("scope-tag", { type: "string", describe: "Filter by scope tag" })
                .option("superseded", { type: "boolean", describe: "Filter to superseded (true) or current (false) rulings only" })
                .option("status", {
                  type: "string",
                  choices: RULING_LIST_FILTERS,
                  describe: "Filter by lifecycle. `accepted` includes spent and expired rulings (superseded records are their own bucket); `current` is what binds now; the unfiltered list hides spent and expired (`all` shows everything); `--format md` renders the Decisions listing",
                }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) =>
              handleRulingList(
                { scopeTag: argv["scope-tag"] as string | undefined, superseded: argv.superseded as boolean | undefined, status: argv.status as string | undefined },
                ctx,
              ),
            );
          },
        )
        .command(
          "current",
          "What binds now: the head of each chain, by scope tag, newest first",
          (y2) => addFormatOption(y2.option("scope", { type: "string", describe: "Only this scope tag" })),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) => handleRulingCurrent(argv.scope as string | undefined, ctx));
          },
        )
        .command(
          "get <id>",
          "Get a ruling",
          (y2) =>
            addFormatOption(
              y2.positional("id", { type: "string", demandOption: true, describe: "Ruling ID (e.g. r-[canonical])" }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) => handleRulingGetWithLedger(argv.id as string, ctx));
          },
        )
        .command(
          "create",
          "Record a new ruling. Text is byte-verbatim: no markdown cleanup, no editing inside the quote.",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(
                y2
                  .option("text", { type: "string", demandOption: true, describe: "Verbatim ruling text" })
                  .option("attribution", {
                    type: "string",
                    choices: RULING_ATTRIBUTIONS,
                    demandOption: true,
                    describe:
                      "Claimed source of this ruling -- a CLAIM asserted by the recorder, not verified by storybloq. " +
                      "See src/core/ruling.ts's module docblock for the full docs statement.",
                  })
                  .option("date", { type: "string", demandOption: true, describe: "Ruling date (YYYY-MM-DD)" })
                  .option("client-task-id", { type: "string", describe: "Explicit caller identity, if not resolvable from the session" })
                  .option("supersedes", { type: "string", describe: "Local ruling this replaces" })
                  .option("answers", { type: "string", describe: "Checkpoint this ruling answers, resolved with it in one transaction (ISS-1436)" })
                  .option("answers-generation", { type: "number", describe: "With --answers: the checkpoint's generation" })
                  .option("answers-revision", { type: "number", describe: "With --answers: the checkpoint's revision" })
                  .option("answers-digest", { type: "string", describe: "With --answers: the checkpoint's digest" })
                  .option("answers-artifact", { type: "string", describe: "With --answers: the reviewed artifact (acceptance)" })
                  .option("node", { type: "string", describe: "Node name (orchestrator only): record the ruling on that node's board" })
                  .options(RULING_NARRATIVE_OPTIONS)
                  .options(RULING_RELATION_OPTIONS),
                {
                  extends: { ...SPLIT_LIST, describe: "Local ruling this adds to (repeatable)" },
                  "scope-tag": { ...SPLIT_LIST, describe: "Scope tag (repeatable)" },
                  "cites-answer": {
                    ...LITERAL_KEEP_BLANK,
                    describe: "Cite and answer a checkpoint: <id>:<generation>:<revision>:<digest>[:<artifactRef>] (repeatable)",
                  },
                  cites: {
                    ...SPLIT_LIST,
                    describe:
                      "Ticket or issue this ruling binds (repeatable). Adds the new ruling id to that item's citesRulings, " +
                      "which is how the ruling reaches an agent working the item. Never replaces existing citations. " +
                      "On an orchestrator, node:ref is checked and the reply prints the command that cites it on the node; .:ref is the root's own item.",
                  },
                },
              ),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            // ISS-1429 commit 4: an explicit single-board write on a node, under allowNodeWrites.
            const eff = resolveRootWithNode(root, argv.node as string | undefined, true, format);
            if (!eff.ok) {
              writeOutput(eff.output, format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleRulingCreate(
                {
                  text: argv.text as string,
                  attribution: argv.attribution as string,
                  date: argv.date as string,
                  scopeTags: (argv["scope-tag"] as string[] | undefined) ?? [],
                  cites: argv.cites as string[] | undefined,
                  clientTaskId: argv["client-task-id"] as string | undefined,
                  supersedes: argv.supersedes as string | undefined,
                  ...narrativeArgs(argv),
                  ...relationArgs(argv),
                  ...answerArgs(argv),
                },
                format,
                eff.root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
              if (process.exitCode === ExitCode.OK) await (await import("./commands/projection.js")).refreshProjectionAfterWrite(eff.root);
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "supersede <id>",
          "Supersede a ruling -- link an existing ruling with --with, or create a new superseding ruling with --text/--attribution/--date",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(
                y2
                  .positional("id", { type: "string", demandOption: true, describe: "Ruling ID being superseded" })
                  .option("with", { type: "string", describe: "Existing ruling ID that supersedes <id>" })
                  .option("text", { type: "string", describe: "Verbatim text for a new superseding ruling" })
                  .option("attribution", { type: "string", choices: RULING_ATTRIBUTIONS, describe: "Claimed source of the new ruling" })
                  .option("date", { type: "string", describe: "Date of the new ruling (YYYY-MM-DD)" })
                  .option("client-task-id", { type: "string", describe: "Explicit caller identity, if not resolvable from the session" })
                  .option("branch", { type: "boolean", default: false, describe: "Knowingly record a second successor for <id> (a branch: no single ruling is current until resolved)" })
                  .options(RULING_NARRATIVE_OPTIONS)
                  .options(RULING_RELATION_OPTIONS)
                  .conflicts("with", "text")
                  .conflicts("with", "attribution")
                  .conflicts("with", "date"),
                { extends: { ...SPLIT_LIST, describe: "Local ruling this adds to (repeatable)" }, "scope-tag": { ...SPLIT_LIST, describe: "Scope tag for a new superseding ruling (repeatable)" } },
              ),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleRulingSupersede(
                argv.id as string,
                {
                  withId: argv.with as string | undefined,
                  text: argv.text as string | undefined,
                  attribution: argv.attribution as string | undefined,
                  date: argv.date as string | undefined,
                  scopeTags: argv["scope-tag"] as string[] | undefined,
                  clientTaskId: argv["client-task-id"] as string | undefined,
                  branch: argv.branch as boolean,
                  ...narrativeArgs(argv),
                  ...relationArgs(argv),
                },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
              if (process.exitCode === ExitCode.OK) await (await import("./commands/projection.js")).refreshProjectionAfterWrite(root);
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "propose",
          "Propose a ruling (T-522). A proposal binds nothing until `ruling accept` records who ruled; drafting a replacement revokes nothing.",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(
                y2
                  .option("text", { type: "string", demandOption: true, describe: "Verbatim proposed text" })
                  .option("attribution", { type: "string", choices: RULING_ATTRIBUTIONS, demandOption: true, describe: "Claimed source of the proposal (a CLAIM, not verified by storybloq)" })
                  .option("date", { type: "string", demandOption: true, describe: "Proposal date (YYYY-MM-DD)" })
                  .option("proposes-to-supersede", { type: "string", describe: "Accepted ruling this proposal would replace once accepted; refused if the target is dangling or not accepted" })
                  .option("client-task-id", { type: "string", describe: "Explicit caller identity, if not resolvable from the session" })
                  .options(RULING_NARRATIVE_OPTIONS)
                  .options(RULING_RELATION_OPTIONS),
                {
                  extends: { ...SPLIT_LIST, describe: "Local ruling this adds to (repeatable)" },
                  "scope-tag": { ...SPLIT_LIST, describe: "Scope tag (repeatable)" },
                  for: { ...SPLIT_LIST, describe: "Ticket or issue the proposal is for (repeatable). Written on the proposal only; the item gains the citation at accept, never before" },
                },
              ),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runRulingWrite(argv, format, (root) =>
              handleRulingPropose(
                {
                  text: argv.text as string,
                  attribution: argv.attribution as string,
                  date: argv.date as string,
                  scopeTags: (argv["scope-tag"] as string[] | undefined) ?? [],
                  proposesToSupersede: argv["proposes-to-supersede"] as string | undefined,
                  proposedFor: argv.for as string[] | undefined,
                  clientTaskId: argv["client-task-id"] as string | undefined,
                  ...narrativeArgs(argv),
                  ...relationArgs(argv),
                },
                format,
                root,
              ),
            );
          },
        )
        .command(
          "accept <id>",
          "Accept a proposed ruling (T-522): records a claim of authority and cites it from every item it was proposed for, in one transaction. --revision is the digest of what was reviewed (from `ruling get`), not proof of who approved.",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Proposed ruling ID" })
                .option("revision", { type: "string", demandOption: true, describe: "payloadDigest of the proposal as reviewed; refused if the digest-covered payload changed since (narrative edits do not change it)" })
                .option("attribution", { type: "string", choices: RULING_ATTRIBUTIONS, demandOption: true, describe: "Claimed source of the acceptance" })
                .option("date", { type: "string", demandOption: true, describe: "Acceptance date (YYYY-MM-DD)" })
                .option("branch", { type: "boolean", default: false, describe: "Knowingly accept a second successor for the proposal's target (a branch)" })
                .option("client-task-id", { type: "string", describe: "Explicit caller identity, if not resolvable from the session" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runRulingWrite(argv, format, (root) =>
              handleRulingAccept(
                argv.id as string,
                {
                  revision: argv.revision as string,
                  attribution: argv.attribution as string,
                  date: argv.date as string,
                  branch: argv.branch as boolean,
                  clientTaskId: argv["client-task-id"] as string | undefined,
                },
                format,
                root,
              ),
            );
          },
        )
        .command(
          "withdraw <id>",
          "Withdraw a proposed ruling (T-522). Proposed records only; an accepted ruling is superseded, never withdrawn.",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Proposed ruling ID" })
                .option("reason", { type: "string", describe: "Why it is withdrawn (recorded on the record)" })
                .option("client-task-id", { type: "string", describe: "Explicit caller identity, if not resolvable from the session" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runRulingWrite(argv, format, (root) =>
              handleRulingWithdraw(
                argv.id as string,
                { reason: argv.reason as string | undefined, clientTaskId: argv["client-task-id"] as string | undefined },
                format,
                root,
              ),
            );
          },
        )
        .command(
          "complete <id>",
          "Record that an accepted ruling has done its job (T-567): appends ending kind spent. It stays accepted but no longer binds; citations of it read as ended.",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Accepted ruling ID" })
                .option("reason", { type: "string", demandOption: true, describe: "What ended it (recorded on the record)" })
                .option("client-task-id", { type: "string", describe: "Explicit caller identity, if not resolvable from the session" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runRulingWrite(argv, format, (root) =>
              handleRulingComplete(
                argv.id as string,
                { reason: argv.reason as string, clientTaskId: argv["client-task-id"] as string | undefined },
                format,
                root,
              ),
            );
          },
        )
        .command(
          "expire <id>",
          "Record that an accepted ruling's time ran out (T-567): appends ending kind expired, dated today or --date. Also records a passed expiresOn as stored evidence.",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Accepted ruling ID" })
                .option("reason", { type: "string", demandOption: true, describe: "Why it expired (recorded on the record)" })
                .option("date", { type: "string", describe: "When it expired (YYYY-MM-DD, not in the future); defaults to today (UTC)" })
                .option("client-task-id", { type: "string", describe: "Explicit caller identity, if not resolvable from the session" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runRulingWrite(argv, format, (root) =>
              handleRulingExpire(
                argv.id as string,
                { reason: argv.reason as string, date: argv.date as string | undefined, clientTaskId: argv["client-task-id"] as string | undefined },
                format,
                root,
              ),
            );
          },
        )
        .demandCommand(1, "Specify a ruling subcommand: list, get, create, supersede, propose, accept, withdraw, complete, expire")
        .strict(),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// gate-ack (T-474)
// ---------------------------------------------------------------------------

export function registerGateAckCommand(yargs: Argv): Argv {
  return yargs.command(
    "gate-ack",
    "Manage duet-mode gate-ack records",
    (y) =>
      y
        .command(
          "list",
          "List gate-acks",
          (y2) =>
            addFormatOption(
              y2
                .option("arrangement", { type: "string", describe: "Filter by arrangement ID" })
                .option("ticket", { type: "string", describe: "Filter by ticket ref" }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) =>
              handleGateAckList({ arrangement: argv.arrangement as string | undefined, ticket: argv.ticket as string | undefined }, ctx),
            );
          },
        )
        .command(
          "get <id>",
          "Get a gate-ack",
          (y2) =>
            addFormatOption(
              y2.positional("id", { type: "string", demandOption: true, describe: "Gate-ack ID (e.g. g-[canonical])" }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) => handleGateAckGet(argv.id as string, ctx));
          },
        )
        .command(
          "create",
          "Create a gate-ack",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .option("arrangement", { type: "string", demandOption: true, describe: "Arrangement ID this gate-ack authorizes against" })
                .option("gate", { type: "string", demandOption: true, describe: "Gate name declared on the arrangement (e.g. plan-ack, pre-commit-ack)" })
                .option("ticket", { type: "string", demandOption: true, describe: "Ticket ref this ack applies to" })
                .option("plan-file", { type: "string", describe: "Path to plan.md -- computes a plan-hash pin" })
                .option("from-staged", { type: "boolean", describe: "Compute a tree-digest pin from the currently staged index" })
                .option("codex-session-id", { type: "string", describe: "Independent-review session id, if any (acceptance 7)" })
                .option("verdict", { type: "string", describe: "Independent-review verdict, if any (acceptance 7)" })
                .option("rounds", { type: "number", describe: "Independent-review round count, if any (acceptance 7)" })
                .option("deltas", {
                  type: "string",
                  describe:
                    "Ratify-with-deltas text. For pre-commit-ack, restricted BY CONVENTION to non-mutating caveats " +
                    "(a note, a follow-up-issue pointer) -- never a condition requiring the staged content to differ, " +
                    "since by the time this ack is checked the commit it applies to has already been made.",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleGateAckCreate(
                {
                  arrangement: argv.arrangement as string,
                  gate: argv.gate as string,
                  ticket: argv.ticket as string,
                  planFile: argv["plan-file"] as string | undefined,
                  fromStaged: argv["from-staged"] as boolean | undefined,
                  codexSessionId: argv["codex-session-id"] as string | undefined,
                  verdict: argv.verdict as string | undefined,
                  rounds: argv.rounds as number | undefined,
                  deltas: argv.deltas as string | undefined,
                },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "contest <id>",
          "Mark a gate-ack contested (record + surfaced flag only, T-474 acceptance 6)",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Gate-ack ID" })
                .option("reason", { type: "string", demandOption: true, describe: "Why this ack is contested" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleGateAckContest(argv.id as string, argv.reason as string, format, root));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .demandCommand(1, "Specify a gate-ack subcommand: list, get, create, contest")
        .strict(),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// land (ISS-1432)
// ---------------------------------------------------------------------------

export function registerLandCommand(yargs: Argv): Argv {
  return yargs.command(
    "land <sha>",
    "Push exactly one reviewed commit onto a remote branch after trailer, hygiene and secrets checks (MCP: storybloq_land)",
    (y) =>
      arrayOptions(addFormatOption(
        y
          .positional("sha", { type: "string", demandOption: true, describe: "The commit to land, or <base>..<head> for a linear range" })
          .option("remote", { type: "string", default: "origin", describe: "Remote whose URL is the destination" })
          .option("branch", { type: "string", default: "main", describe: "Remote branch to land on" })
          .option("repo", { type: "string", describe: "Repository to land from (default: the current directory)" })
          .option("item", { type: "string", describe: "Ticket or issue to record the landing receipt on (on the landed repository's board)" })
          .option("close", { type: "boolean", describe: "With --item: complete the item in a closing commit on the landed head, pushed with the range in one push (T-576)" })
          .option("secrets-scan", { type: "boolean", default: true, describe: "Scan the commit with gitleaks (--no-secrets-scan skips it)" }),
      ), {
        // Comma literal and no trim, so a{1,3} reaches the handler whole; an empty
        // pattern is kept so land's own refusal names it instead of it vanishing.
        "trailer-pattern": { ...LITERAL_KEEP_BLANK, describe: "Extra refused trailer regex (repeatable; adds to the defaults)" },
        "hygiene-pattern": { ...LITERAL_KEEP_BLANK, describe: "Extra refused added-line pattern as name=regex (repeatable)" },
      }),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const { landEnv } = await import("../core/land.js");
      const { runLandCommand } = await import("./run.js");
      // The board matters only for the receipt, so it is discovered only with --item,
      // and a discovery failure becomes land's own HELD 0 instead of aborting the CLI.
      let boardRoot: string | null = null;
      let boardError: string | undefined;
      // The board is the landed repository's own (ISS-1503), as on the MCP tool.
      const repo = (argv.repo as string | undefined) ?? process.cwd();
      if (argv.item !== undefined) {
        try {
          const { resolveLandBoard } = await import("../core/land-board.js");
          const { LOCAL_TIMEOUT_MS, defaultRunner } = await import("../core/land.js");
          boardRoot = await resolveLandBoard(repo, landEnv(process.env), defaultRunner, LOCAL_TIMEOUT_MS);
        } catch (err) {
          boardError = err instanceof Error ? err.message : String(err);
        }
      }
      const strings = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v === undefined ? [] : [String(v)]);
      const result = await runLandCommand(argv as BoardWriteArgv, format, landEnv(process.env), {
        sha: String(argv.sha),
        repo,
        remote: argv.remote as string,
        branch: argv.branch as string,
        boardRoot,
        ...(boardError !== undefined ? { boardError } : {}),
        ...(argv.item !== undefined ? { item: String(argv.item) } : {}),
        ...(argv.close === true ? { close: {} } : {}),
        secretsScan: argv["secrets-scan"] !== false,
        trailerPatterns: strings(argv["trailer-pattern"]),
        hygienePatterns: strings(argv["hygiene-pattern"]),
      });
      writeOutput(result.output, format);
      process.exitCode = result.exitCode;
    },
  );
}

// ---------------------------------------------------------------------------
// landings (T-477)
// ---------------------------------------------------------------------------

export function registerLandingsCommand(yargs: Argv): Argv {
  return yargs.command(
    "landings",
    "Commits that touched tickets/issues, with review coverage (CLI-only; no MCP tool)",
    (y) =>
      addFormatOption(
        y
          .option("since", {
            type: "string",
            describe: "Show landings after this ref (exclusive), instead of the last 200 commits on HEAD",
          })
          .option("limit", {
            type: "number",
            describe: "Cap the number of commits scanned (default 200 without --since; overrides that default with --since too)",
          }),
      ),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      await runReadCommand(format, (ctx) =>
        handleLandings(
          {
            since: argv.since as string | undefined,
            limit: argv.limit as number | undefined,
          },
          ctx,
        ),
      );
    },
  );
}

// ---------------------------------------------------------------------------
// earmark (T-475)
// ---------------------------------------------------------------------------

export function registerEarmarkCommand(yargs: Argv): Argv {
  return yargs.command(
    "earmark",
    "Manage duet-mode assignment earmarks (pick-exclusion for tickets/issues)",
    (y) =>
      y
        .command(
          "get <ref>",
          "Get the earmark on a ticket or issue",
          (y2) =>
            addNodeOption(addFormatOption(
              y2.positional("ref", { type: "string", demandOption: true, describe: "Ticket or issue ref" }),
            )),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const nodeName = argv.node as string | undefined;
            if (nodeName) {
              const orchRoot = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
              if (!orchRoot) { writeOutput(formatError("not_found", "No .story/ project found.", format), format); process.exitCode = ExitCode.USER_ERROR; return; }
              const eff = resolveRootWithNode(orchRoot, nodeName, false, format);
              if (!eff.ok) { writeOutput(eff.output, format); process.exitCode = ExitCode.USER_ERROR; return; }
              await runReadCommandWithRoot(format, eff.root, (ctx) => handleEarmarkGet(argv.ref as string, ctx));
            } else {
              await runReadCommand(format, (ctx) => handleEarmarkGet(argv.ref as string, ctx));
            }
          },
        )
        .command(
          "reserve <ref>",
          "Reserve a ticket or issue for a role, pending pickup",
          (y: Argv) => addCommitOption(((y2) =>
            addNodeOption(addFormatOption(
              y2
                .positional("ref", { type: "string", demandOption: true, describe: "Ticket or issue ref" })
                .option("role", { type: "string", choices: EARMARK_ROLES, demandOption: true, describe: "Role this reservation is held for" })
                .option("arrangement", { type: "string", describe: "Covering arrangement ID; required if more than one active arrangement covers this item" }),
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              // Node routing (ISS-1077) is handled BY the handler itself: `root`
              // stays the discovered (orchestrator) root always -- arrangements
              // only ever live there (Q3) -- and `node` is passed straight
              // through so the handler can resolve the item's own root
              // separately. This is deliberately NOT `resolveRootWithNode`'s
              // single-effective-root pattern (used by ticket/issue commands),
              // which has no way to express "two different roots for two
              // different purposes in the same call."
              const result = await runBoardWrite(argv, format, async () => handleEarmarkReserve(
                { ref: argv.ref as string, role: argv.role as (typeof EARMARK_ROLES)[number], arrangement: argv.arrangement as string | undefined },
                format,
                root,
                argv.node as string | undefined,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "assign <ref>",
          "Assign a ticket or issue's earmark directly to a live session (direct placement, or an explicit reserved -> assigned conversion)",
          (y: Argv) => addCommitOption(((y2) =>
            addNodeOption(addFormatOption(
              y2
                .positional("ref", { type: "string", demandOption: true, describe: "Ticket or issue ref" })
                .option("to", { type: "string", demandOption: true, describe: "Target session selector (id or unambiguous prefix)" })
                .option("role", { type: "string", choices: EARMARK_ROLES, demandOption: true, describe: "Role the target session must hold on the covering arrangement" })
                .option("arrangement", { type: "string", describe: "Covering arrangement ID; required if more than one active arrangement covers this item" }),
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleEarmarkAssign(
                {
                  ref: argv.ref as string,
                  to: argv.to as string,
                  role: argv.role as (typeof EARMARK_ROLES)[number],
                  arrangement: argv.arrangement as string | undefined,
                },
                format,
                root,
                argv.node as string | undefined,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "release <ref>",
          "Release (clear) a ticket or issue's earmark",
          (y: Argv) => addCommitOption(((y2) =>
            addNodeOption(addFormatOption(
              y2
                .positional("ref", { type: "string", demandOption: true, describe: "Ticket or issue ref" })
                .option("arrangement", { type: "string", describe: "Sanity check only: must match the earmark's own authorizing arrangement ID if given (release authorizes via that stored ID, not current bounds coverage)" }),
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleEarmarkRelease(
                { ref: argv.ref as string, arrangement: argv.arrangement as string | undefined },
                format,
                root,
                argv.node as string | undefined,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .demandCommand(1, "Specify an earmark subcommand: get, reserve, assign, release")
        .strict(),
    () => {},
  );
}

export function registerReferenceCommand(yargs: Argv): Argv {
  return yargs.command(
    "reference",
    "Print CLI command and MCP tool reference",
    (y) => addFormatOption(y),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const output = handleReference(format);
      writeOutput(output, format);
    },
  );
}

// ---------------------------------------------------------------------------
// setup-skill
// ---------------------------------------------------------------------------
// recommend
// ---------------------------------------------------------------------------

export function registerRecommendCommand(yargs: Argv): Argv {
  return yargs.command(
    "recommend",
    "Context-aware work suggestions",
    (y) =>
      addFormatOption(y).option("count", {
        type: "number",
        default: 5,
        describe: "Number of recommendations (1-10)",
      }).option("with-actionability", {
        type: "boolean",
        default: false,
        describe: "Show actionability status/reason per row plus an Excluded section (ISS-1154)",
      }),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const raw = Number(argv.count) || 5;
      const count = Math.max(1, Math.min(10, Math.floor(raw)));
      await runReadCommand(format, (ctx) => handleRecommend(ctx, count, Boolean(argv["with-actionability"])));
    },
  );
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

export function registerDispatchCommand(yargs: Argv): Argv {
  return yargs.command(
    "dispatch [ids..]",
    "Dispatch work to Agent View background sessions",
    (y) =>
      // empty: "preserve" so a supplied blank or separator-only positional still
      // reaches the handler and is reported as an invalid ID, rather than
      // collapsing to [] and silently taking the recommendation branch.
      arrayPositional(addFormatOption(y), "ids", {
        comma: "split",
        empty: "preserve",
        trim: "segments",
        emptyAfterSplit: "drop",
        describe: "Ticket/issue IDs to dispatch (T-XXX, ISS-XXX)",
      })
        .option("recommend", {
          type: "boolean",
          default: false,
          describe: "Show recommended dispatch plan without executing",
        })
        .option("all", {
          type: "boolean",
          default: false,
          describe: "Dispatch all recommended items",
        })
        .option("count", {
          type: "number",
          default: 3,
          describe: "Number of recommendations to consider (1-8)",
        })
        .option("yes", {
          alias: "y",
          type: "boolean",
          default: false,
          describe: "Execute without confirmation",
        })
        .option("dry-run", {
          type: "boolean",
          default: false,
          describe: "Show plan without executing",
        }),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const raw = Number(argv.count) || 3;
      const count = Math.max(1, Math.min(8, Math.floor(raw)));
      const dryRun = !!(argv.recommend || argv.dryRun);

      const ids: readonly string[] | "all" = argv.all
        ? "all"
        : (argv.ids as string[] | undefined) ?? [];

      if (ids !== "all" && ids.length === 0) {
        await runReadCommand(format, (ctx) => handleDispatchRecommend(ctx, count));
        return;
      }

      await runReadCommand(format, (ctx) =>
        handleDispatch(ctx, { ids, count, dryRun, yes: !!argv.yes }),
      );
    },
  );
}

// ---------------------------------------------------------------------------
// lesson
// ---------------------------------------------------------------------------

export function registerLessonCommand(yargs: Argv): Argv {
  return yargs.command(
    "lesson",
    "Manage lessons",
    (y) =>
      y
        .command(
          "list",
          "List lessons",
          (y2) =>
            addFormatOption(
              y2
                .option("status", {
                  type: "string",
                  describe: `Filter by status (${LESSON_STATUSES.join(", ")})`,
                })
                .option("tag", {
                  type: "string",
                  describe: "Filter by tag",
                })
                .option("source", {
                  type: "string",
                  describe: `Filter by source (${LESSON_SOURCES.join(", ")})`,
                }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) =>
              handleLessonList(
                {
                  status: argv.status as string | undefined,
                  tag: argv.tag as string | undefined,
                  source: argv.source as string | undefined,
                },
                ctx,
              ),
            );
          },
        )
        .command(
          "get <id>",
          "Get a lesson",
          (y2) =>
            addFormatOption(
              y2.positional("id", {
                type: "string",
                demandOption: true,
                describe: "Lesson ID (e.g. L-001)",
              }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseLessonId(argv.id as string);
            await runReadCommand(format, (ctx) => handleLessonGet(id, ctx));
          },
        )
        .command(
          "digest",
          "Compiled ranked digest of active lessons",
          (y2) =>
            arrayOptions(
              addFormatOption(y2).option("limit", {
                type: "number",
                describe: "Cap the digest to the top N lessons by reinforcement (T-320)",
              }),
              {
                select: {
                  ...SPLIT_LIST,
                  describe: "Filter to lessons matching phase:<id>, component:<name>, or item:<id> selectors (T-320)",
                },
              },
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) =>
              handleLessonDigest(ctx, {
                limit: argv.limit as number | undefined,
                select: argv.select as string[] | undefined,
              }),
            );
          },
        )
        .command(
          "create",
          "Create a lesson",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(y2
                .option("title", {
                  type: "string",
                  demandOption: true,
                  describe: "Lesson title",
                })
                .option("content", {
                  type: "string",
                  describe: "Lesson content (the actionable rule)",
                })
                .option("context", {
                  type: "string",
                  demandOption: true,
                  describe: "What happened that produced this lesson",
                })
                .option("source", {
                  type: "string",
                  demandOption: true,
                  // ISS-1189 pins these as the required flag's usage choices, so
                  // create keeps yargs choices (ISS-1482: list and update use the shared text).
                  choices: [...LESSON_SOURCES],
                  describe: "Lesson source",
                })
                .option("supersedes", {
                  type: "string",
                  describe: "ID of lesson this supersedes",
                })
                .option("stdin", {
                  type: "boolean",
                  describe: "Read content from stdin",
                })
                .conflicts("content", "stdin")
                .check((argv) => {
                  if (!argv.content && !argv.stdin) {
                    throw new Error(
                      "Specify either --content or --stdin",
                    );
                  }
                  return true;
                }),
              { tags: { ...SPLIT_LIST, describe: "Tags for the lesson" } },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError("not_found", "No .story/ project found.", format),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }

            try {
              let content: string;
              if (argv.stdin) {
                content = await readStdinContent();
              } else {
                content = argv.content as string;
              }
              const result = await runBoardWrite(argv, format, async () => handleLessonCreate(
                {
                  title: argv.title as string,
                  content,
                  context: argv.context as string,
                  source: argv.source as string,
                  tags: argv.tags as string[] | undefined,
                  supersedes: argv.supersedes as string | undefined ?? null,
                },
                format,
                root,
              ));
              writeOutput(applyHandlerWarnings(result.output, format, result.warnings ?? []), format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "update <id>",
          "Update a lesson",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Lesson ID (e.g. L-001)",
                })
                .option("title", {
                  type: "string",
                  describe: "New title",
                })
                .option("content", {
                  type: "string",
                  describe: "New content",
                })
                .option("context", {
                  type: "string",
                  describe: "New context",
                })
                .option("clear-tags", {
                  type: "boolean",
                  describe: "Clear all tags",
                })
                .option("status", {
                  type: "string",
                  describe: `New status (${LESSON_STATUSES.join(", ")})`,
                })
                .option("stdin", {
                  type: "boolean",
                  describe: "Read content from stdin",
                })
                .conflicts("content", "stdin")
                .conflicts("tags", "clear-tags"),
              {
                tags: {
                  ...SPLIT_LIST,
                  describe: "New tags (replaces existing)",
                  requireValue: "Use --clear-tags to clear tags.",
                },
              },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseLessonId(argv.id as string);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError("not_found", "No .story/ project found.", format),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }

            let content: string | undefined;
            if (argv.stdin) {
              content = await readStdinContent();
            } else {
              content = argv.content as string | undefined;
            }

            try {
              const result = await runBoardWrite(argv, format, async () => handleLessonUpdate(
                id,
                {
                  title: argv.title as string | undefined,
                  content,
                  context: argv.context as string | undefined,
                  tags: argv.tags as string[] | undefined,
                  clearTags: argv["clear-tags"] as boolean | undefined,
                  status: argv.status as string | undefined,
                },
                format,
                root,
              ));
              writeOutput(applyHandlerWarnings(result.output, format, result.warnings ?? []), format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "reinforce <id>",
          "Reinforce a lesson -- increment reinforcement count and update lastValidated",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2.positional("id", {
                type: "string",
                demandOption: true,
                describe: "Lesson ID (e.g. L-001)",
              }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseLessonId(argv.id as string);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError("not_found", "No .story/ project found.", format),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleLessonReinforce(id, format, root));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "delete <id>",
          "Delete a lesson",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", {
                  type: "string",
                  demandOption: true,
                  describe: "Lesson ID (e.g. L-001)",
                })
                .option("hard", {
                  type: "boolean",
                  default: false,
                  describe: "Force physical removal (skip soft delete in team mode)",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const id = parseLessonId(argv.id as string);
            const hard = argv.hard as boolean;
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(
                formatError("not_found", "No .story/ project found.", format),
                format,
              );
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const { resolveAndNormalizeLessonRef, RefResolutionError } = await import("../core/ref-normalization.js");
              const { loadProject } = await import("../core/index.js");
              const { state } = await loadProject(root);
              const resolvedId = resolveAndNormalizeLessonRef(state, id);
              const lesson = state.lessonByID(resolvedId);
              const result = await runBoardWrite(argv, format, async () => handleLessonDelete(resolvedId, format, root, hard, lesson?.displayId ?? resolvedId));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { RefResolutionError } = await import("../core/ref-normalization.js");
              if (err instanceof RefResolutionError) {
                // ISS-805: an ambiguous ref is caller input, not a project
                // conflict; classify it invalid_input, keep missing as not_found.
                const code = err.reason === "missing" ? "not_found" : "invalid_input";
                writeOutput(formatError(code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .demandCommand(1, "Specify a lesson subcommand: list, get, digest, create, update, reinforce, delete"),
  );
}

// ---------------------------------------------------------------------------
// node
// ---------------------------------------------------------------------------

export function registerNodeCommand(yargs: Argv): Argv {
  return yargs.command(
    "node",
    "Federation node operations",
    (y) =>
      y
        .command(
          "add <name>",
          "Add a node to orchestrator config",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(y2
                .positional("name", {
                  type: "string",
                  demandOption: true,
                  describe: "Node name (lowercase alphanumeric, hyphens, underscores)",
                })
                .option("path", {
                  type: "string",
                  demandOption: true,
                  describe: "Path to node directory (absolute or ~/relative)",
                })
                .option("stack", {
                  type: "string",
                  describe: "Tech stack (e.g. npm, swift-spm, cargo)",
                })
                .option("role", {
                  type: "string",
                  describe: "Human-readable role description",
                })
                .option("kind", {
                  type: "string",
                  describe: "Node kind (e.g. library, service, app)",
                })
                .option("summary", {
                  type: "string",
                  describe: "One-line status summary",
                }),
              {
                "depends-on": { ...LEGACY_SPLIT_LIST, describe: "Node names this depends on" },
                link: {
                  ...LITERAL_KEEP_BLANK,
                  describe: "Runtime link (node or node:via_desc)",
                },
              },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const links = (argv.link as string[] | undefined)?.map((l) => {
                const colonIdx = l.indexOf(":");
                if (colonIdx === -1) return { to: l };
                return { to: l.slice(0, colonIdx), via: l.slice(colonIdx + 1) };
              });
              const result = await runBoardWrite(argv, format, async () => handleNodeAdd(
                {
                  name: argv.name as string,
                  path: argv.path as string,
                  stack: argv.stack as string | undefined,
                  role: argv.role as string | undefined,
                  kind: argv.kind as string | undefined,
                  summary: argv.summary as string | undefined,
                  dependsOn: argv["depends-on"] as string[] | undefined,
                  links,
                },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "register <path>",
          "Register a repository as a node and link it back (run from the root; two separate writes to two boards, not atomic: can leave a partial state that running it again completes)",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("path", {
                  type: "string",
                  demandOption: true,
                  describe: "Path to the node repository (relative to this shell's directory)",
                })
                .option("as", {
                  type: "string",
                  describe: "Node name (default: the directory name, lower-cased)",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleNodeRegister(
                {
                  path: resolveOrchestratorArg(argv.path, process.cwd()) ?? String(argv.path),
                  ...(typeof argv.as === "string" ? { as: argv.as } : {}),
                },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "unregister <name>",
          "Unlink a node and remove it from this root (run from the root; two separate writes to two boards, not atomic: can leave a partial state that running it again completes)",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("name", { type: "string", demandOption: true, describe: "Node name to unregister" })
                .option("force", { type: "boolean", default: false, describe: "Remove even with dangling references" })
                .option("prune", { type: "boolean", default: false, describe: "Remove and clean dependsOn references in other nodes" })
                .option("root-only", { type: "boolean", default: false, describe: "Remove only this root's entry when the node cannot be reached or belongs elsewhere" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleNodeUnregister(
                argv.name as string,
                { force: argv.force === true, prune: argv.prune === true, rootOnly: argv["root-only"] === true },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "unlink",
          "Clear which orchestrator THIS project belongs to (run from the node)",
          (y: Argv) => addCommitOption(((y2) => addFormatOption(y2))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleNodeUnlink(format, root));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "link [orchestrator]",
          "Record which orchestrator THIS project belongs to (run from the node)",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2.positional("orchestrator", {
                type: "string",
                describe: "Path to the orchestrator project (defaults to the recorded one, revalidated)",
              })
                .option("force", {
                  type: "boolean",
                  default: false,
                  describe: "Replace a pointer that names a different orchestrator",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleNodeLink(
                // T-520: resolved against the SHELL's directory, not the
                // project root -- see `resolveOrchestratorArg`.
                { orchestrator: resolveOrchestratorArg(argv.orchestrator, process.cwd()), force: argv.force === true },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "remove <name>",
          "Remove a node from orchestrator config",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("name", {
                  type: "string",
                  demandOption: true,
                  describe: "Node name to remove",
                })
                .option("force", {
                  type: "boolean",
                  default: false,
                  describe: "Remove even with dangling references",
                })
                .option("prune", {
                  type: "boolean",
                  default: false,
                  describe: "Remove and clean dependsOn references in other nodes",
                }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const result = await runBoardWrite(argv, format, async () => handleNodeRemove(
                argv.name as string,
                {
                  force: argv.force as boolean,
                  prune: argv.prune as boolean,
                },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "update <name>",
          "Update an existing node's metadata",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(y2
                .positional("name", {
                  type: "string",
                  demandOption: true,
                  describe: "Node name to update",
                })
                .option("path", {
                  type: "string",
                  describe: "New path to node directory",
                })
                .option("stack", {
                  type: "string",
                  describe: "New tech stack",
                })
                .option("role", {
                  type: "string",
                  describe: "New role description",
                })
                .option("kind", {
                  type: "string",
                  describe: "New node kind",
                })
                .option("summary", {
                  type: "string",
                  describe: "New status summary",
                })
                .option("clear-depends-on", {
                  type: "boolean",
                  default: false,
                  describe: "Clear all dependencies",
                })
                .option("clear-links", {
                  type: "boolean",
                  default: false,
                  describe: "Clear all runtime links",
                }),
              {
                "depends-on": { ...LEGACY_SPLIT_LIST, describe: "Replace dependsOn list" },
                link: {
                  ...LITERAL_KEEP_BLANK,
                  describe: "Replace links (node or node:via_desc)",
                },
              },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const root = (
              await import("../core/project-root-discovery.js")
            ).discoverProjectRoot();
            if (!root) {
              writeOutput(formatError("not_found", "No .story/ project found.", format), format);
              process.exitCode = ExitCode.USER_ERROR;
              return;
            }
            try {
              const links = (argv.link as string[] | undefined)?.map((l) => {
                const colonIdx = l.indexOf(":");
                if (colonIdx === -1) return { to: l };
                return { to: l.slice(0, colonIdx), via: l.slice(colonIdx + 1) };
              });
              const result = await runBoardWrite(argv, format, async () => handleNodeUpdate(
                argv.name as string,
                {
                  path: argv.path as string | undefined,
                  stack: argv.stack as string | undefined,
                  role: argv.role as string | undefined,
                  kind: argv.kind as string | undefined,
                  summary: argv.summary as string | undefined,
                  dependsOn: argv["depends-on"] as string[] | undefined,
                  clearDependsOn: argv["clear-depends-on"] as boolean,
                  links,
                  clearLinks: argv["clear-links"] as boolean,
                },
                format,
                root,
              ));
              writeOutput(result.output, format);
              process.exitCode = result.exitCode ?? ExitCode.OK;
            } catch (err: unknown) {
              if (err instanceof CliValidationError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const { ProjectLoaderError } = await import("../core/errors.js");
              if (err instanceof ProjectLoaderError) {
                writeOutput(formatError(err.code, err.message, format), format);
                process.exitCode = ExitCode.USER_ERROR;
                return;
              }
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
              process.exitCode = ExitCode.USER_ERROR;
            }
          },
        )
        .command(
          "list",
          "List configured nodes",
          (y2) => addFormatOption(y2),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, handleNodeList);
          },
        )
        .demandCommand(1, "Specify a node subcommand: add, remove, update, list")
        .strict(),
    () => {},
  );
}

// ---------------------------------------------------------------------------
// health
// ---------------------------------------------------------------------------

/**
 * T-502: `storybloq health`. Runs with OR WITHOUT a `.story/` project, so a
 * missing root is not an error here the way it is for `selftest`: the
 * no-project case is exactly when a newcomer most needs the answer.
 *
 * `projectDir` is `process.cwd()`, the invocation directory, because that is
 * where Claude Code resolves project settings and `.mcp.json` from. The
 * discovered ledger root supplies config only.
 */
export function registerHealthCommand(yargs: Argv): Argv {
  return yargs.command(
    "health",
    "Check the tooling around this project: auto-compact window, CLI version, Codex review bridge, /story skill, cross-session messaging",
    (y) =>
      arrayOption(
        addFormatOption(y).option("refresh", {
          type: "boolean",
          default: false,
          describe: "Force the registry lookup even when the 24 hour cache is fresh",
        }),
        "only",
        {
          // Comma-split so `--only cli-version,codex-bridge` works the way a
          // user expects; a bare `--only` is rejected, because omitting the
          // flag is already the way to run everything and a bare flag that
          // silently meant "all" would hide a typo'd value.
          comma: "split",
          emptyAfterSplit: "reject",
          empty: "drop",
          trim: "always",
          requireValue: "Pass at least one check id, or omit --only to run them all.",
          describe: "Run only these checks (usage-window, cli-version, codex-bridge, skill-version, cross-session-inbound, hook-duplicates, codex-approvals)",
        },
      ),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const { HEALTH_CHECK_IDS } = await import("../core/health/types.js");
      const requested: string[] = (Array.isArray(argv.only) ? (argv.only as unknown[]) : [])
        .filter((v): v is string => typeof v === "string");
      const unknown = requested.filter((id) => !(HEALTH_CHECK_IDS as readonly string[]).includes(id));
      if (unknown.length > 0) {
        writeOutput(
          formatError(
            "invalid_input",
            `Unknown check id: ${unknown.join(", ")}. Valid ids: ${HEALTH_CHECK_IDS.join(", ")}.`,
            format,
          ),
          format,
        );
        process.exitCode = ExitCode.USER_ERROR;
        return;
      }
      const projectDir = process.cwd();
      const ledgerRoot = (await import("../core/project-root-discovery.js")).discoverProjectRoot() ?? null;
      const { handleHealth } = await import("./commands/health.js");
      const result = await handleHealth({ ledgerRoot, projectDir }, format, {
        ...(requested.length > 0 ? { only: requested as never } : {}),
        refresh: argv.refresh === true,
      });
      writeOutput(result.output, format);
      // Deliberately always OK: a tooling report is information, not a gate,
      // so scripts and hooks can call it without arming a failure.
      process.exitCode = ExitCode.OK;
    },
  );
}

// ---------------------------------------------------------------------------
// selftest
// ---------------------------------------------------------------------------

export function registerSelftestCommand(yargs: Argv): Argv {
  return yargs.command(
    "selftest",
    "Run integration smoke test -- create/update/delete cycle across all entity types",
    (y) => addFormatOption(y),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      const root = (
        await import("../core/project-root-discovery.js")
      ).discoverProjectRoot();
      if (!root) {
        writeOutput(
          formatError("not_found", "No .story/ project found.", format),
          format,
        );
        process.exitCode = ExitCode.USER_ERROR;
        return;
      }
      try {
        const result = await handleSelftest(root, format);
        writeOutput(result.output, format);
        process.exitCode = result.exitCode ?? ExitCode.OK;
      } catch (err: unknown) {
        if (err instanceof CliValidationError) {
          writeOutput(formatError(err.code, err.message, format), format);
          process.exitCode = ExitCode.USER_ERROR;
          return;
        }
        const { ProjectLoaderError } = await import("../core/errors.js");
        if (err instanceof ProjectLoaderError) {
          writeOutput(formatError(err.code, err.message, format), format);
          process.exitCode = ExitCode.USER_ERROR;
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        writeOutput(formatError("io_error", message, format), format);
        process.exitCode = ExitCode.USER_ERROR;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// codex-review
// ---------------------------------------------------------------------------

export function registerCodexReviewCommand(yargs: Argv): Argv {
  return yargs.command(
    "codex-review <kind>",
    "Run native Codex review and emit an autonomous guide report",
    (y) =>
      y
        .positional("kind", {
          type: "string",
          choices: ["plan", "code"] as const,
          demandOption: true,
          describe: "Review kind",
        })
        .option("session", {
          type: "string",
          demandOption: true,
          describe: "Storybloq session ID",
        })
        .option("format", {
          type: "string",
          default: "guide-report",
          choices: ["guide-report"] as const,
          describe: "Output format",
        }),
    async (argv) => {
      try {
        const { handleCodexReview } = await import("./commands/codex-review.js");
        const result = await handleCodexReview({
          kind: argv.kind as CodexReviewKind,
          sessionId: argv.session as string,
          format: "guide-report",
        });
        writeOutput(JSON.stringify(result, null, 2), "json");
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        writeOutput(formatError("io_error", message, "json"), "json");
        process.exitCode = ExitCode.USER_ERROR;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// setup-review (T-536)
// ---------------------------------------------------------------------------

export function registerSetupReviewCommand(yargs: Argv): Argv {
  return yargs.command(
    "setup-review <action>",
    "Run the setup flow's independent plan review and print the package's review lines",
    (y) =>
      y
        .positional("action", {
          type: "string",
          choices: ["gate", "run", "status"] as const,
          demandOption: true,
          describe: "gate opens a setup and probes for a reviewer; run reviews the packet on stdin; status prints the review lines",
        })
        .option("setup", { type: "string", describe: "Setup id from gate (SS-...)" })
        .option("backend", { type: "string", choices: ["codex", "claude"] as const, describe: "Reviewer to start (run only)" })
        .option("new-cycle", { type: "boolean", default: false, describe: "Open a new review cycle after an owner adjustment (run only)" })
        .option("reason", { type: "string", describe: "The owner's adjustment that opens the new cycle" })
        .option("skipped", { type: "boolean", default: false, describe: "Record the owner's choice to continue without review (status only)" }),
    async (argv) => {
      const { handleSetupReviewGate, handleSetupReviewRun, handleSetupReviewStatus } = await import("./commands/setup-review.js");
      const { STOP_LINES } = await import("../core/setup-review.js");
      const { readFileSync } = await import("node:fs");
      const io = { cwd: process.cwd(), env: process.env, stdin: () => readFileSync(0), deps: {} };
      const setup = argv.setup as string | undefined;
      try {
        let result;
        if (argv.action === "gate") {
          result = await handleSetupReviewGate(io, setup !== undefined ? { setup } : {});
        } else if (setup === undefined) {
          result = { stdout: "Setup review: --setup <id> is required; run storybloq setup-review gate first.\n", exitCode: 2 };
        } else if (argv.action === "run") {
          result = await handleSetupReviewRun(io, {
            setup,
            ...(argv.backend !== undefined ? { backend: argv.backend as "codex" | "claude" } : {}),
            newCycle: argv["new-cycle"] === true,
            ...(argv.reason !== undefined ? { reason: argv.reason as string } : {}),
          });
        } else {
          result = await handleSetupReviewStatus(io, { setup, skipped: argv.skipped === true });
        }
        process.stdout.write(result.stdout);
        process.exitCode = result.exitCode;
      } catch (err: unknown) {
        process.stdout.write(`Setup review: ${err instanceof Error ? err.message : String(err)}\n${STOP_LINES.join("\n")}\n`);
        process.exitCode = 6;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// setup-apply, setup-report (T-538)
// ---------------------------------------------------------------------------

export function registerSetupApplyCommand(yargs: Argv): Argv {
  return yargs.command(
    "setup-apply",
    "Apply an approved setup payload (standard input), resume a setup, or record the owner's resolutions",
    (y) =>
      y
        .option("setup", { type: "string", describe: "Setup id (SS-...), with --resume or --resolve" })
        .option("resume", { type: "boolean", default: false, describe: "Continue the setup from the ledger" })
        .option("resolve", { type: "string", describe: "JSON array of {target, resolution, ownerWords, reviewRevision?}" }),
    async (argv) => {
      const { handleSetupApply } = await import("./commands/setup-apply.js");
      const { readFileSync } = await import("node:fs");
      const io = { cwd: process.cwd(), env: process.env, stdin: () => readFileSync(0) };
      try {
        const result = await handleSetupApply(io, {
          resume: argv.resume === true,
          ...(argv.setup !== undefined ? { setup: argv.setup as string } : {}),
          ...(argv.resolve !== undefined ? { resolve: argv.resolve as string } : {}),
        });
        process.stdout.write(result.stdout);
        process.exitCode = result.exitCode;
      } catch (err: unknown) {
        process.stdout.write(`Setup stopped: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 3;
      }
    },
  );
}

export function registerSetupReportCommand(yargs: Argv): Argv {
  return yargs.command(
    "setup-report",
    "Print a setup's live report, or the frozen one with --historical",
    (y) =>
      y
        .option("setup", { type: "string", demandOption: true, describe: "Setup id (SS-...)" })
        .option("historical", { type: "boolean", default: false, describe: "The report frozen at completion" }),
    async (argv) => {
      const { handleSetupReport } = await import("./commands/setup-apply.js");
      const io = { cwd: process.cwd(), env: process.env, stdin: () => Buffer.alloc(0) };
      try {
        const result = await handleSetupReport(io, { setup: argv.setup as string, historical: argv.historical === true });
        process.stdout.write(result.stdout);
        process.exitCode = result.exitCode;
      } catch (err: unknown) {
        process.stdout.write(`Setup report: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 3;
      }
    },
  );
}

export function registerSetupVerifyCommand(yargs: Argv): Argv {
  return yargs.command(
    "setup-verify",
    "Run an establishment ticket's test command; a verified run completes it and turns its stages on",
    (y) => arrayOptions(
      y
        .option("ticket", { type: "string", demandOption: true, describe: "The establishment ticket (T-...)" })
        .option("resolve", { type: "string", choices: ["adapter", "leave-off", "stop"], describe: "Record the owner's answer to an unreadable run" })
        .option("owner-words", { type: "string", describe: "The owner's words for the resolution" })
        .option("run", { type: "string", describe: "The run a resolution answers (the 16 hex its stopped run printed)" })
        .option("reopen", { type: "boolean", describe: "Reopen a ticket closed without a verification result" }),
      {
        // Each word is passed whole (a comma is part of it) and an empty word reaches setup-verify's own refusal.
        argv: { comma: "literal", empty: "preserve", trim: "never", describe: "The adapter's command, one word per value, run with no shell" },
        // An unknown or empty name reaches setup-verify's own refusal rather than vanishing.
        drop: { comma: "split", emptyAfterSplit: "reject", empty: "preserve", trim: "always", describe: "Inherited variables the adapter drops (PYTEST_ADDOPTS, GOFLAGS)" },
      },
    ),
    async (argv) => {
      const { handleSetupVerify } = await import("./commands/setup-verify.js");
      try {
        const result = await handleSetupVerify({ cwd: process.cwd(), env: process.env }, {
          ticket: argv.ticket as string,
          resolve: argv.resolve as "adapter" | "leave-off" | "stop" | undefined,
          argv: argv.argv as string[] | undefined,
          drop: argv.drop as string[] | undefined,
          ownerWords: argv["owner-words"] as string | undefined,
          run: argv.run as string | undefined,
          reopen: argv.reopen as boolean | undefined,
        });
        process.stdout.write(result.stdout);
        process.exitCode = result.exitCode;
      } catch (err: unknown) {
        process.stdout.write(`Setup-verify refused: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exitCode = 2;
      }
    },
  );
}

// ---------------------------------------------------------------------------
// setup
// ---------------------------------------------------------------------------

export function registerUpdateCommand(yargs: Argv): Argv {
  return yargs.command(
    "update",
    "Install the newest storybloq, re-run setup for your AI clients, and say when to restart",
    (y) =>
      y.option("client", {
        type: "string",
        default: "all",
        choices: ["claude", "codex", "all"] as const,
        description: "Client to re-run setup for after the install",
      }),
    async (argv) => {
      const { handleUpdate } = await import("./commands/update.js");
      await handleUpdate({ client: argv.client as SetupClient });
    },
  );
}

export function registerSetupCommand(yargs: Argv): Argv {
  return yargs.command(
    "setup",
    "Install Storybloq skill, MCP, and hooks for AI clients",
    (y) =>
      y
        .option("client", {
          type: "string",
          default: "all",
          choices: ["claude", "codex", "all"] as const,
          description: "Client to configure",
        })
        .option("skip-hooks", {
          type: "boolean",
          default: false,
          description: "Skip hook registration",
        })
        .option("skip-skill", {
          type: "boolean",
          default: false,
          description:
            "Skip the Codex skill-directory copy (--client codex/all only) -- for an install already managed by the storybloq Codex marketplace plugin",
        })
        .option("approve-writes", {
          type: "boolean",
          default: false,
          description: "Codex: approve Storybloq's reviewed write tools so runs with approval policy never can write; never land, setup, node or autonomous-guide paths; prints what else it pre-approves",
        })
        .option("revoke-writes", {
          type: "boolean",
          default: false,
          description: "Codex: remove approval_mode \"approve\" from those write tools, including one you set yourself (Storybloq cannot tell them apart); only removes",
        }),
    async (argv) => {
      const { handleSetup } = await import("./commands/setup-skill.js");
      await handleSetup({
        client: argv.client as SetupClient,
        skipHooks: argv["skip-hooks"] === true,
        skipSkill: argv["skip-skill"] === true,
        approveWrites: argv["approve-writes"] === true,
        revokeWrites: argv["revoke-writes"] === true,
      });
    },
  );
}

// ---------------------------------------------------------------------------
// setup-skill
// ---------------------------------------------------------------------------

export function registerSetupSkillCommand(yargs: Argv): Argv {
  return yargs.command(
    "setup-skill",
    "Compatibility alias for `storybloq setup --client claude`",
    (y) =>
      y.option("skip-hooks", {
        type: "boolean",
        default: false,
        description: "Skip hook registration",
      }),
    async (argv) => {
      const { handleSetupSkill } = await import("./commands/setup-skill.js");
      await handleSetupSkill({ skipHooks: argv["skip-hooks"] === true });
    },
  );
}

// ---------------------------------------------------------------------------
// hook-status
// ---------------------------------------------------------------------------

export function registerHookStatusCommand(yargs: Argv): Argv {
  return yargs.command(
    "hook-status",
    false as unknown as string, // hidden -- machine-facing, not shown in --help
    (y) => y.option("client", {
      type: "string",
      choices: ["claude", "codex"] as const,
      default: "claude" as const,
    }),
    async (argv) => {
      const { handleHookStatus } = await import("./commands/hook-status.js");
      await handleHookStatus({ client: argv.client as "claude" | "codex" });
    },
  );
}

// ---------------------------------------------------------------------------
// hook-bus-tool (T-427: tool-boundary Bus delivery)
// ---------------------------------------------------------------------------

export function registerHookBusToolCommand(yargs: Argv): Argv {
  return yargs.command(
    "hook-bus-tool",
    false as unknown as string, // hidden -- machine-facing PostToolUse hook
    (y) => y,
    async () => {
      const { handleBusToolHook } = await import("./commands/hook-status.js");
      await handleBusToolHook();
    },
  );
}

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

export function registerConfigCommand(yargs: Argv): Argv {
  return yargs.command(
    "config",
    "Manage project configuration",
    (y) =>
      y.command(
        "set-overrides",
        "Set or clear recipe overrides in config.json",
        (y: Argv) => addCommitOption(((y2) =>
          addFormatOption(y2
            .option("json", {
              type: "string",
              describe: "JSON object to merge into recipeOverrides",
            })
            .option("clear", {
              type: "boolean",
              describe: "Remove recipeOverrides entirely (reset to defaults)",
            })
            .option("deep", {
              type: "boolean",
              describe: "Deep-merge --json instead of shallow: objects recurse, null deletes at any depth, arrays and scalars replace",
            })))(y)),
        async (argv) => {
          const { handleConfigSetOverrides } = await import("./commands/config-update.js");
          const { writeOutput } = await import("./run.js");
          const format = argv.format as "json" | "md";
          try {
            const result = await runBoardWrite(argv, format, async () => handleConfigSetOverrides(
              process.cwd(),
              format,
              {
                json: argv.json as string | undefined,
                clear: argv.clear === true,
                deep: argv.deep === true,
              },
            ));
            writeOutput(result.output, format);
            if (result.errorCode) process.exitCode = 1;
          } catch (err: unknown) {
            const { formatError, ExitCode } = await import("../core/output-formatter.js");
            const { ProjectLoaderError } = await import("../core/errors.js");
            if (err instanceof ProjectLoaderError) {
              writeOutput(formatError(err.code, err.message, format), format);
            } else {
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
            }
            process.exitCode = ExitCode.USER_ERROR;
          }
        },
      )
      .command(
        "set-federation",
        "Set federation settings (orchestrator only)",
        (y: Argv) => addCommitOption(((y2) =>
          addFormatOption(y2
            .option("allow-node-writes", {
              type: "boolean",
              describe: "Allow orchestrator MCP tools to write to node .story/ directories",
            })))(y)),
        async (argv) => {
          const { handleConfigSetFederation } = await import("./commands/config-update.js");
          const { writeOutput } = await import("./run.js");
          const format = argv.format as "json" | "md";
          const root = (
            await import("../core/project-root-discovery.js")
          ).discoverProjectRoot();
          if (!root) {
            writeOutput(formatError("not_found", "No .story/ project found.", format), format);
            process.exitCode = ExitCode.USER_ERROR;
            return;
          }
          try {
            const result = await runBoardWrite(argv, format, async () => handleConfigSetFederation(root, format, {
              allowNodeWrites: argv["allow-node-writes"] as boolean | undefined,
            }));
            writeOutput(result.output, format);
            if (result.errorCode) process.exitCode = 1;
          } catch (err: unknown) {
            const { ProjectLoaderError } = await import("../core/errors.js");
            if (err instanceof ProjectLoaderError) {
              writeOutput(formatError(err.code, err.message, format), format);
            } else {
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(formatError("io_error", message, format), format);
            }
            process.exitCode = ExitCode.USER_ERROR;
          }
        },
      )
      .demandCommand(1, "Specify a config subcommand. Available: set-overrides, set-federation"),
  );
}

// ---------------------------------------------------------------------------
// session (ISS-032: hook-driven compaction)
// ---------------------------------------------------------------------------

export function registerSessionCommand(yargs: Argv): Argv {
  return yargs.command(
    "session",
    false as unknown as string, // hidden -- machine-facing
    (y) =>
      y
        .command(
          "compact-prepare",
          "Prepare session for compaction (PreCompact hook)",
          (y2) =>
            y2.option("client", {
              type: "string",
              choices: ["claude", "codex"] as const,
              default: "claude" as const,
              describe: "AI client invoking the PreCompact hook",
            }),
          async (argv) => {
            const { handleSessionCompactPrepare, readHookStdinContext } = await import("./commands/session-compact.js");
            const hookContext = await readHookStdinContext(process.stdin);
            await handleSessionCompactPrepare({
              client: argv.client as "claude" | "codex",
              clientTaskId: hookContext.sessionId,
              cwd: hookContext.cwd,
              transcriptPath: hookContext.transcriptPath,
              trigger: hookContext.trigger,
              subagent: hookContext.subagent,
            });
          },
        )
        .command(
          "resume-prompt",
          "Output resume instruction after compaction (SessionStart hook)",
          (y2) =>
            y2.option("codex-hook-json", {
              type: "boolean",
              default: false,
              describe: "Emit Codex SessionStart hook JSON instead of plain text",
            }),
          async (argv) => {
            try {
              const { handleSessionResumePrompt, readHookStdinContext } = await import("./commands/session-compact.js");
              const hookContext = await readHookStdinContext(process.stdin);
              await handleSessionResumePrompt({
                codexHookJson: argv["codex-hook-json"] === true,
                source: hookContext.source,
                clientTaskId: hookContext.sessionId,
                cwd: hookContext.cwd,
                transcriptPath: hookContext.transcriptPath,
                subagent: hookContext.subagent,
              });
            } catch (err) {
              process.stderr.write(
                `[storybloq] resume-prompt failed: ${err instanceof Error ? err.message : String(err)}\n`,
              );
            }
          },
        )
        .command(
          "intel",
          "T-499: current context usage, expected auto-compact point and its provenance, session facts (works without .story/)",
          (y2) =>
            y2
              .option("format", { type: "string", choices: ["md", "json"] as const, default: "md" as const, describe: "Output format" })
              .option("session-id", { type: "string", describe: "Inspect another session read-only (never captures, persists or classifies)" })
              .option("transcript", { type: "string", describe: "Explicit transcript path, read-only: must be ~/.claude/projects/<project>/<sessionId>.jsonl, or under $CLAUDE_CONFIG_DIR/projects when set, a regular file, not a symlink; a refusal names the rule that failed" })
              .option("caller-model", { type: "string", describe: "Cross-check against the transcript's last model; a mismatch is reported, never overridden" })
              .option("full", { type: "boolean", default: false, describe: "Stream the whole transcript (64 MiB budget) for session-wide counts" })
              .option("client-task-id", { type: "string", describe: "Explicit caller identity, if not resolvable from the session" }),
          async (argv) => {
            const { handleSessionIntel } = await import("./commands/session-intel.js");
            try {
              const result = handleSessionIntel({
                format: argv.format as "json" | "md",
                sessionId: argv["session-id"] as string | undefined,
                transcript: argv.transcript as string | undefined,
                callerModel: argv["caller-model"] as string | undefined,
                full: argv.full === true,
                clientTaskId: argv["client-task-id"] as string | undefined,
              });
              // Project-free template: every byte through writeOutput.
              writeOutput(result.output, outputFormatOf(argv.format));
              if (result.errorCode) process.exitCode = 1;
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(argv.format === "json" ? JSON.stringify({ ok: false, error: message }, null, 2) : message, outputFormatOf(argv.format));
              process.exitCode = 1;
            }
          },
        )
        .command(
          "alert",
          "ISS-1428: tell the context alert about this Claude session: its handover rule, an external cover, its thresholds; no flags prints its state",
          (y2) =>
            y2
              .option("format", { type: "string", choices: ["md", "json"] as const, default: "md" as const, describe: "Output format" })
              .option("handovers", { type: "string", choices: ["elsewhere", "here"] as const, describe: "elsewhere: this session's handovers live outside the ledger, so the notice reports instead of asking (until SessionEnd); here: clears it" })
              .option("where", { type: "string", describe: "With --handovers elsewhere: where they live, one line of 1 to 200 bytes" })
              .option("covered-by", { type: "string", describe: "Record that this compaction is covered by an outside record (one line, 1 to 300 bytes); nothing is read from it" })
              .option("imperative-pct", { type: "number", describe: "This session's imperativePct, above the project's advisoryPct and below its compactNeededPct" })
              .option("imperative-headroom", { type: "number", describe: "This session's imperativeHeadroomTokens" })
              .option("reset-thresholds", { type: "boolean", default: false, describe: "Clear this session's threshold override" })
              .option("client-task-id", { type: "string", describe: "Explicit caller identity, if not resolvable from the session" }),
          async (argv) => {
            const { handleSessionAlert } = await import("./commands/session-alert.js");
            try {
              const result = handleSessionAlert({
                format: argv.format as "json" | "md",
                clientTaskId: argv["client-task-id"] as string | undefined,
                handovers: argv.handovers as string | undefined,
                where: argv.where as string | undefined,
                coveredBy: argv["covered-by"] as string | undefined,
                imperativePct: argv["imperative-pct"] as number | undefined,
                imperativeHeadroom: argv["imperative-headroom"] as number | undefined,
                resetThresholds: argv["reset-thresholds"] === true,
              });
              writeOutput(result.output, outputFormatOf(argv.format));
              if (result.errorCode) process.exitCode = 1;
            } catch (err: unknown) {
              const message = err instanceof Error ? err.message : String(err);
              writeOutput(argv.format === "json" ? JSON.stringify({ ok: false, error: message }, null, 2) : message, outputFormatOf(argv.format));
              process.exitCode = 1;
            }
          },
        )
        .command(
          "intel-start",
          "T-499: capture the auto-compact setting for this process era (SessionStart hook: startup|resume|clear|compact)",
          (y2) =>
            y2.option("client", {
              type: "string",
              choices: ["claude", "codex"] as const,
              default: "claude" as const,
              describe: "AI client invoking the SessionStart hook",
            }),
          async (argv) => {
            try {
              const { readHookStdinContext } = await import("./commands/session-compact.js");
              const { handleSessionIntelStart } = await import("./commands/session-intel.js");
              const hookContext = await readHookStdinContext(process.stdin);
              handleSessionIntelStart({
                client: argv.client as "claude" | "codex",
                source: hookContext.source,
                sessionId: hookContext.sessionId,
                cwd: hookContext.cwd,
                transcriptPath: hookContext.transcriptPath,
                subagent: hookContext.subagent,
              });
              // T-528: awaited, never detached; one hash pass, and a structural
              // write with no git only when the ledger moved.
              let projectRoot: string | null = null;
              try {
                projectRoot = (await import("../core/project-root-discovery.js")).discoverProjectRoot(hookContext.cwd ?? process.cwd());
              } catch {
                projectRoot = null;
              }
              if (projectRoot) await (await import("./commands/projection.js")).refreshProjectionAtSessionStart(projectRoot);
            } catch (err) {
              // Hook contract: always exit 0, never block a session start.
              process.stderr.write(
                `[storybloq] intel-start failed: ${err instanceof Error ? err.message : String(err)}\n`,
              );
            }
          },
        )
        .command(
          "intel-prompt",
          "T-499: synchronous context-pressure sample; emits additionalContext at imperative (UserPromptSubmit hook)",
          (y2) =>
            y2.option("client", {
              type: "string",
              choices: ["claude", "codex"] as const,
              default: "claude" as const,
              describe: "AI client invoking the UserPromptSubmit hook",
            }),
          async (argv) => {
            try {
              const { readHookStdinContext } = await import("./commands/session-compact.js");
              const { handleSessionIntelPrompt } = await import("./commands/session-intel.js");
              // The payload carries the whole prompt: a 1 MiB cap, and the
              // prompt field itself is never read.
              const hookContext = await readHookStdinContext(process.stdin, 200, { maxBytes: 1024 * 1024 });
              const outcome = handleSessionIntelPrompt({
                client: argv.client as "claude" | "codex",
                sessionId: hookContext.sessionId,
                cwd: hookContext.cwd,
                transcriptPath: hookContext.transcriptPath,
              });
              if (outcome.output !== null) process.stdout.write(outcome.output + "\n");
            } catch (err) {
              // Hook contract: always exit 0, never block a prompt.
              process.stderr.write(
                `[storybloq] intel-prompt failed: ${err instanceof Error ? err.message : String(err)}\n`,
              );
            }
          },
        )
        .command(
          "limit-stop",
          // T-534 tombstone, hidden: installs that still carry the retired
          // StopFailure hook land here and only run the retirement.
          false as unknown as string,
          (y2) => y2,
          async () => {
            try {
              const { handleSessionLimitStop, readHookStdinContext } = await import("./commands/session-compact.js");
              // Drain the hook payload; nothing in it is used.
              await readHookStdinContext(process.stdin);
              await handleSessionLimitStop();
            } catch (err) {
              // Hook contract: always exit 0; the session is already stopped.
              process.stderr.write(
                `[storybloq] limit-stop failed: ${err instanceof Error ? err.message : String(err)}\n`,
              );
            }
          },
        )
        .command(
          "clear-compact [sessionId]",
          "Clear stale compact marker (admin)",
          (y2) =>
            y2
              .positional("sessionId", {
                type: "string",
                describe: "Session ID (optional -- scans for compactPending session if omitted)",
              })
              .option("force", {
                type: "boolean",
                default: false,
                describe: "Clear a FINALIZE park left by the retired usage-limit auto-resume while git is unavailable (recovers to IMPLEMENT)",
              }),
          async (argv) => {
            const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
            const root = discoverProjectRoot();
            if (!root) {
              process.stderr.write("No .story/ project found.\n");
              process.exitCode = 1;
              return;
            }
            const { handleSessionClearCompact } = await import("./commands/session-compact.js");
            try {
              const result = await handleSessionClearCompact(root, argv.sessionId as string | undefined, {
                force: argv.force === true,
              });
              process.stdout.write(result + "\n");
            } catch (err: unknown) {
              process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
              process.exitCode = 1;
            }
          },
        )
        .command(
          "stop [sessionId]",
          "Stop an active session (admin)",
          (y2) =>
            y2.positional("sessionId", {
              type: "string",
              describe: "Session ID (optional -- stops active session if omitted)",
            }),
          async (argv) => {
            const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
            const root = discoverProjectRoot();
            if (!root) {
              process.stderr.write("No .story/ project found.\n");
              process.exitCode = 1;
              return;
            }
            const { handleSessionStop } = await import("./commands/session-compact.js");
            try {
              const result = await handleSessionStop(root, argv.sessionId as string | undefined);
              process.stdout.write(result + "\n");
            } catch (err: unknown) {
              process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
              process.exitCode = 1;
            }
          },
        )
        .command(
          "list",
          "List sessions on disk (admin)",
          (y2) =>
            y2
              .option("status", {
                type: "string",
                describe: "Filter by status",
                choices: ["active", "completed", "superseded", "all"] as const,
                default: "all",
              })
              .option("format", {
                type: "string",
                describe: "Output format",
                choices: ["text", "json"] as const,
                default: "text",
              })
              // ISS-910: this command is EXEMPT from the shared md/json
              // envelope axis -- its text/json contract predates it and was
              // deliberately hardened (ISS-897). Documented here instead.
              .epilogue(
                'JSON output (--format json) emits this command\'s own top-level shape {"sessions", "damaged"} -- ' +
                "NOT the shared {\"version\": 1, \"data\"} envelope other commands use -- and --raw is not defined here. " +
                "The text/json axis predates the shared envelope and its raw contract is preserved deliberately.",
              ),
          async (argv) => {
            const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
            const root = discoverProjectRoot();
            if (!root) {
              process.stderr.write("No .story/ project found.\n");
              process.exitCode = 1;
              return;
            }
            const { handleSessionList } = await import("./commands/session.js");
            try {
              const result = await handleSessionList(root, {
                status: argv.status as "active" | "completed" | "superseded" | "all",
                format: argv.format as "text" | "json",
              });
              process.stdout.write(result + "\n");
            } catch (err: unknown) {
              process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
              process.exitCode = 1;
            }
          },
        )
        .command(
          "show <sessionId>",
          "Show details of a session (admin)",
          (y2) =>
            y2
              .positional("sessionId", {
                type: "string",
                describe: "Session ID or unique prefix",
                demandOption: true,
              })
              .option("format", {
                type: "string",
                describe: "Output format",
                choices: ["text", "json"] as const,
                default: "text",
              })
              // ISS-910: same exemption as `session list` -- own shape, no envelope.
              .epilogue(
                'JSON output (--format json) emits this command\'s own top-level shape {"state", "recentEvents"} -- ' +
                "NOT the shared {\"version\": 1, \"data\"} envelope other commands use -- and --raw is not defined here. " +
                "The text/json axis predates the shared envelope and its raw contract is preserved deliberately.",
              )
              .option("events", {
                type: "number",
                describe: "Number of recent events to include (non-negative integer)",
                default: 10,
              })
              .check((argv) => {
                const n = argv.events as number;
                if (!Number.isInteger(n) || n < 0) {
                  throw new Error("--events must be a non-negative integer");
                }
                return true;
              }),
          async (argv) => {
            const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
            const root = discoverProjectRoot();
            if (!root) {
              process.stderr.write("No .story/ project found.\n");
              process.exitCode = 1;
              return;
            }
            const { handleSessionShow } = await import("./commands/session.js");
            try {
              const result = await handleSessionShow(root, argv.sessionId as string, {
                format: argv.format as "text" | "json",
                events: argv.events as number,
              });
              process.stdout.write(result + "\n");
            } catch (err: unknown) {
              process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
              process.exitCode = 1;
            }
          },
        )
        .command(
          "repair [sessionId]",
          "Supersede orphaned sessions (admin)",
          (y2) =>
            y2
              .positional("sessionId", {
                type: "string",
                describe: "Session ID or unique prefix (optional -- scans for orphans if omitted)",
              })
              .option("dry-run", {
                type: "boolean",
                describe: "Report candidates without writing",
                default: false,
              })
              .option("all", {
                type: "boolean",
                describe: "Include stale sessions that don't match the finished-orphan signature",
                default: false,
              })
              .option("yes", {
                type: "boolean",
                describe: "Skip interactive confirmation",
                default: false,
              }),
          async (argv) => {
            const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
            const root = discoverProjectRoot();
            if (!root) {
              process.stderr.write("No .story/ project found.\n");
              process.exitCode = 1;
              return;
            }
            const { handleSessionRepair } = await import("./commands/session.js");
            try {
              const result = await handleSessionRepair(root, {
                selector: argv.sessionId as string | undefined,
                dryRun: argv["dry-run"] as boolean,
                all: argv.all as boolean,
                yes: argv.yes as boolean,
                stdin: process.stdin,
                stdout: process.stdout,
              });
              process.stdout.write(result + "\n");
            } catch (err: unknown) {
              process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
              process.exitCode = 1;
            }
          },
        )
        .command(
          "delete <sessionId>",
          "Delete a session directory (admin, destructive)",
          (y2) =>
            y2
              .positional("sessionId", {
                type: "string",
                describe: "Session ID or unique prefix",
                demandOption: true,
              })
              .option("yes", {
                type: "boolean",
                describe: "Required: confirm destructive removal",
                default: false,
              }),
          async (argv) => {
            const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
            const root = discoverProjectRoot();
            if (!root) {
              process.stderr.write("No .story/ project found.\n");
              process.exitCode = 1;
              return;
            }
            const { handleSessionDelete } = await import("./commands/session.js");
            try {
              const result = await handleSessionDelete(root, argv.sessionId as string, {
                yes: argv.yes as boolean,
              });
              process.stdout.write(result + "\n");
            } catch (err: unknown) {
              process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
              process.exitCode = 1;
            }
          },
        )
        .command(
          "health [sessionId]",
          "Derive and display session health state",
          (y2) =>
            y2.positional("sessionId", {
              type: "string",
              describe: "Session ID (optional -- uses active session if omitted)",
            }),
          async (argv) => {
            const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
            const root = discoverProjectRoot();
            if (!root) {
              process.stderr.write("No .story/ project found.\n");
              process.exitCode = 1;
              return;
            }
            const { handleSessionHealth } = await import("./commands/session-health.js");
            try {
              await handleSessionHealth(root, argv.sessionId as string | undefined);
            } catch (err: unknown) {
              process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
              process.exitCode = 1;
            }
          },
        )
        .command(
          "watch [sessionId]",
          "Stream session health state changes",
          (y2) =>
            y2
              .positional("sessionId", {
                type: "string",
                describe: "Session ID (optional -- uses active session if omitted)",
              })
              .option("events", {
                type: "boolean",
                describe: "Emit raw JSON events (one per line)",
                default: false,
              })
              .option("quiet", {
                type: "boolean",
                describe: "Only emit on health state transitions",
                default: false,
              }),
          async (argv) => {
            const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
            const root = discoverProjectRoot();
            if (!root) {
              process.stderr.write("No .story/ project found.\n");
              process.exitCode = 1;
              return;
            }
            const { handleSessionWatch } = await import("./commands/session-watch.js");
            try {
              await handleSessionWatch(root, argv.sessionId as string | undefined, {
                events: argv.events as boolean,
                quiet: argv.quiet as boolean,
              });
            } catch (err: unknown) {
              process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
              process.exitCode = 1;
            }
          },
        )
        .command(
          "milestone <kind>",
          "Report a self-described work milestone for presence display (duet/arrangement sessions)",
          (y2) =>
            y2
              .positional("kind", {
                type: "string",
                choices: ["implementing", "gate-hold", "blocked-external", "reviewing"] as const,
                demandOption: true,
                describe: "What this session is doing right now",
              })
              .option("gate-name", {
                type: "string",
                describe: "Required for kind=gate-hold: which gate is being held at",
              })
              .option("note", {
                type: "string",
                describe: "Optional free-text note",
              })
              .option("client-task-id", {
                type: "string",
                describe: "Explicit caller identity, if not resolvable from the session",
              })
              .option("format", {
                type: "string",
                choices: ["text", "json"] as const,
                default: "text",
              }),
          async (argv) => {
            const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
            const root = discoverProjectRoot();
            if (!root) {
              process.stderr.write("No .story/ project found.\n");
              process.exitCode = 1;
              return;
            }
            const { MilestoneWriteSchema, handleSessionMilestone } = await import("./commands/session-milestone.js");
            const rawInput = {
              kind: argv.kind,
              ...(argv["gate-name"] !== undefined ? { gateName: argv["gate-name"] } : {}),
              ...(argv.note !== undefined ? { note: argv.note } : {}),
            };
            const parsed = MilestoneWriteSchema.safeParse(rawInput);
            if (!parsed.success) {
              process.stderr.write(`Invalid milestone input: ${parsed.error.issues.map((i) => i.message).join("; ")}\n`);
              process.exitCode = 1;
              return;
            }
            const result = handleSessionMilestone(root, parsed.data, argv["client-task-id"] as string | undefined);
            if (argv.format === "json") {
              process.stdout.write(JSON.stringify(result, null, 2) + "\n");
            } else if (result.ok) {
              process.stdout.write(`Milestone recorded: ${result.kind} at ${result.at}\n`);
            } else {
              process.stderr.write(`${result.message}\n`);
            }
            if (!result.ok) process.exitCode = 1;
          },
        )
        .demandCommand(
          1,
          "Specify a session subcommand: compact-prepare, resume-prompt, intel, intel-start, intel-prompt, clear-compact, stop, list, show, repair, delete, health, watch, milestone",
        )
        .strict(),
    () => {},
  );
}

// MARK: - Roster Command (T-507)

/**
 * `storybloq roster start|heartbeat|end|list`. The three writes are the Claude
 * Code function-hooks path (a Mod would run them through
 * `$.process.run` with `--stdin --format json`); they never load project
 * state and always answer with one JSON envelope on stdout, `no_project`
 * included. `list` is the human and MCP read, Bus merged, terminal seats
 * hidden unless `--all`.
 */
export const ROSTER_BODY_MAX_BYTES = 4096;

export function registerRosterCommand(yargs: Argv): Argv {
  const write = (kind: "start" | "heartbeat" | "end", description: string) =>
    (y: Argv) =>
      y.command(
        kind,
        description,
        (y2) => {
          // Each operation exposes exactly the fields its strict body schema
          // accepts (a flag the schema rejects would answer invalid_input).
          let y3 = y2
            .option("stdin", { type: "boolean", default: false, describe: `Read the JSON body from stdin (${ROSTER_BODY_MAX_BYTES} bytes max)` })
            .option("client-task-id", { type: "string", describe: "Seat identity; default: CLAUDE_CODE_SESSION_ID or CODEX_THREAD_ID" })
            .option("agent-id", { type: "string", describe: "Subagent id for a subagent seat" });
          if (kind === "start") {
            y3 = y3
              .option("session-id", { type: "string", describe: "The client session id (default: the task id)" })
              .option("description", { type: "string", describe: "A short label (200 bytes)" });
          } else {
            y3 = y3.option("generation", { type: "number", describe: "The generation from the start result" });
          }
          if (kind === "end") {
            y3 = y3.option("state", { type: "string", choices: ["completed", "failed", "killed", "detached"] as const, describe: "The terminal state" });
          }
          return y3.option("format", { type: "string", choices: ["json"] as const, default: "json", describe: "JSON only" });
        },
        async (argv) => {
          const { handleRosterWrite, parseRosterBody, identityFallbackFromEnvironment } = await import("./commands/roster.js");
          const { ExitCode, errorEnvelope } = await import("../core/output-formatter.js");
          const answer = (output: string, exitCode: number): void => {
            process.stdout.write(output + "\n");
            if (exitCode !== 0) process.exitCode = exitCode;
          };
          let body: Record<string, unknown> = {};
          if (argv.stdin) {
            // Bounded read: the body's fields are byte-capped, so the whole
            // body is too; past the ceiling the read stops and the answer is
            // invalid_input rather than an unbounded buffer.
            const chunks: Buffer[] = [];
            let total = 0;
            for await (const chunk of process.stdin) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              total += buf.length;
              if (total > ROSTER_BODY_MAX_BYTES) {
                answer(JSON.stringify(errorEnvelope("invalid_input", `roster body exceeds ${ROSTER_BODY_MAX_BYTES} bytes`), null, 2), ExitCode.USER_ERROR);
                return;
              }
              chunks.push(buf);
            }
            const parsed = parseRosterBody(Buffer.concat(chunks).toString("utf-8"));
            if (!parsed.ok) {
              answer(JSON.stringify(errorEnvelope("invalid_input", parsed.message), null, 2), ExitCode.USER_ERROR);
              return;
            }
            body = parsed.body;
          }
          // Flags fill in what the body left out; the body wins.
          const a = argv as Record<string, unknown>;
          const flagged: Record<string, unknown> = {
            ...(a["client-task-id"] !== undefined ? { clientTaskId: a["client-task-id"] } : {}),
            ...(a["agent-id"] !== undefined ? { agentId: a["agent-id"] } : {}),
            ...(a["session-id"] !== undefined ? { sessionId: a["session-id"] } : {}),
            ...(a.description !== undefined ? { description: a.description } : {}),
            ...(a.generation !== undefined ? { generation: a.generation } : {}),
            ...(a.state !== undefined ? { state: a.state } : {}),
          };
          const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
          // `null` (no ledger above the cwd) is the only no_project answer. A
          // throw is an unreadable .story/ and is said as io_error, so a caller
          // never caches "no project here" over a permissions failure.
          let root: string | null;
          try {
            root = discoverProjectRoot();
          } catch (err) {
            answer(JSON.stringify(errorEnvelope("io_error", err instanceof Error ? err.message : String(err)), null, 2), ExitCode.USER_ERROR);
            return;
          }
          const result = handleRosterWrite(root, kind, { ...flagged, ...body }, identityFallbackFromEnvironment());
          answer(result.output, result.exitCode);
        },
      );
  return yargs.command(
    "roster",
    "Seat roster: who is working this ledger right now (T-507)",
    (y) =>
      write("start", "Start (or restart) a seat: a session or one of its subagents")(
        write("heartbeat", "Refresh a running seat's lastSeenAt")(
          write("end", "End a seat with a terminal state")(y),
        ),
      )
        .command(
          "list",
          "List seats: running by default, every seat with --all",
          (y2) =>
            addFormatOption(y2).option("all", { type: "boolean", default: false, describe: "Include terminal seats (completed/failed/killed/detached)" }),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const { handleRosterList } = await import("./commands/roster.js");
            await runReadCommand(format, (ctx) => handleRosterList(ctx, { all: argv.all as boolean }));
          },
        )
        .demandCommand(1, "Specify a roster subcommand: start, heartbeat, end, list")
        .strict(),
    () => {},
  );
}

// MARK: - Device Command (T-573)

export function registerDeviceCommand(yargs: Argv): Argv {
  return yargs.command(
    "device <action>",
    "Device custody across every checkout on this machine: hold, return, who, list; clear is for a human",
    (y) =>
      y
        .positional("action", { type: "string", choices: ["hold", "return", "who", "list", "clear"] as const, demandOption: true })
        .option("id", { type: "string", describe: "Device id (a slug)" })
        .option("kind", { type: "string", describe: "phone, tablet, slot or simulator (a first hold)" })
        .option("label", { type: "string", describe: "A short label, never a serial (a first hold)" })
        .option("check", { type: "string", describe: "The verification done (return, clear)" })
        .option("reason", { type: "string", describe: "Why the holder is cleared (clear)" })
        .option("client-task-id", { type: "string", describe: "The caller's task identity (hold, return)" }),
    async (argv) => {
      const { handleDevice } = await import("./commands/device.js");
      const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
      let projectRoot: string | null = null;
      try { projectRoot = discoverProjectRoot() ?? null; } catch { projectRoot = null; }
      try {
        const out = await handleDevice(argv.action as never, {
          id: argv.id as string | undefined,
          kind: argv.kind as string | undefined,
          label: argv.label as string | undefined,
          check: argv.check as string | undefined,
          reason: argv.reason as string | undefined,
          clientTaskId: argv["client-task-id"] as string | undefined,
        }, { projectRoot });
        process.stdout.write(`${out}\n`);
      } catch (err) {
        if (err instanceof CliValidationError) {
          process.stdout.write(`${formatError(err.code, err.message, "md")}\n`);
          process.exitCode = ExitCode.USER_ERROR;
          return;
        }
        throw err;
      }
    },
  );
}

// MARK: - Feedback Command

/** T-568: `state render --role owner`, the owner view of this board (printed, and cached under .story/cache/state). */
export function registerStateCommand(yargs: Argv): Argv {
  return yargs.command(
    "state <subcommand>",
    "Derived state pages",
    (y) =>
      y.command(
        "render",
        "Print and cache the owner view",
        (sub) =>
          addFormatOption(sub.option("role", { type: "string", demandOption: true, describe: "Which view (owner)" })),
        async (argv) => {
          const { handleStateRender } = await import("./commands/state.js");
          const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
          const root = discoverProjectRoot(process.cwd());
          if (!root) {
            process.stdout.write("No .story/ project found.\n");
            process.exitCode = 1;
            return;
          }
          const result = await handleStateRender(root, argv.role as string, argv.format === "json" ? "json" : "md");
          process.stdout.write(result.output + "\n");
          if (result.exitCode) process.exitCode = result.exitCode;
        },
      ),
    () => undefined,
  );
}

export function registerJourneyCommand(yargs: Argv): Argv {
  const run = async (args: { ref?: string; all?: boolean; scope?: string }, format: unknown) => {
    const { handleJourneyRead } = await import("./commands/journey.js");
    const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
    const root = discoverProjectRoot(process.cwd());
    if (!root) {
      process.stdout.write("No .story/ project found.\n");
      process.exitCode = 1;
      return;
    }
    const result = await handleJourneyRead(root, args, format === "json" ? "json" : "md");
    process.stdout.write(result.output + "\n");
    if (result.exitCode) process.exitCode = result.exitCode;
  };
  /** A journey write: through the board write runner (git report, --commit, hygiene). */
  const write = async (argv: Record<string, unknown> & { _: (string | number)[] }, fn: (root: string, format: RulingOutputFormat, md: "md" | "json") => Promise<import("./types.js").CommandResult>) => {
    const format = parseOutputFormat(argv.format as string);
    const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
    const root = discoverProjectRoot(process.cwd());
    if (!root) {
      writeOutput(formatError("not_found", "No .story/ project found.", format), format);
      process.exitCode = ExitCode.USER_ERROR;
      return;
    }
    try {
      const result = await fn(root, format, format === "json" ? "json" : "md");
      writeOutput(result.output, format);
      process.exitCode = result.exitCode ?? ExitCode.OK;
    } catch (err: unknown) {
      const { ProjectLoaderError } = await import("../core/errors.js");
      if (err instanceof CliValidationError || err instanceof ProjectLoaderError) {
        writeOutput(formatError(err.code, err.message, format), format);
        process.exitCode = ExitCode.USER_ERROR;
        return;
      }
      throw err;
    }
  };
  return yargs.command(
    "journey <subcommand>",
    "Journeys: features over tickets",
    (y) =>
      y
        .command("get <ref>", "Show a journey", (sub) => addFormatOption(sub.positional("ref", { type: "string", demandOption: true })), (argv) => run({ ref: argv.ref as string }, argv.format))
        .command(
          "create",
          "Create a journey",
          (sub) => addCommitOption(addFormatOption(arrayOptions(sub
            .option("title", { type: "string", demandOption: true })
            .option("scope", { type: "string", demandOption: true, choices: ["release", "after", "not-in"] })
            .option("notes", { type: "string" }), { child: { ...SPLIT_LIST, describe: "A ticket (canonical or display id), stored as its stable id" } }))),
          (argv) => write(argv, (root, format, md) => runBoardWrite(argv, format, async () => {
            const { handleJourneyCreate } = await import("./commands/journey.js");
            return handleJourneyCreate(root, { title: argv.title as string, scope: argv.scope as string, child: argv.child as string[] | undefined, notes: argv.notes as string | undefined }, md);
          })),
        )
        .command(
          "update <ref>",
          "Update a journey",
          (sub) => addCommitOption(addFormatOption(arrayOptions(sub
            .positional("ref", { type: "string", demandOption: true })
            .option("title", { type: "string" })
            .option("scope", { type: "string", choices: ["release", "after", "not-in"] })
            .option("notes", { type: "string" })
            .option("lifecycle", { type: "string", choices: ["active", "archived", "deleted"] }), {
            "add-child": { ...SPLIT_LIST, describe: "A ticket, stored as its stable id" },
            "remove-child": { ...SPLIT_LIST, describe: "The exact stored child id" },
          }))),
          (argv) => write(argv, (root, format, md) => runBoardWrite(argv, format, async () => (await import("./commands/journey.js")).handleJourneyUpdate(root, argv.ref as string, {
            title: argv.title as string | undefined,
            scope: argv.scope as string | undefined,
            addChild: argv["add-child"] as string[] | undefined,
            removeChild: argv["remove-child"] as string[] | undefined,
            notes: argv.notes as string | undefined,
            lifecycle: argv.lifecycle as string | undefined,
          }, md))),
        )
        .command(
          "coverage",
          "Tickets in no journey",
          (sub) => addFormatOption(sub.option("phase", { type: "string" }).option("limit", { type: "number" })),
          async (argv) => {
            const { handleJourneyCoverage } = await import("./commands/journey.js");
            const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
            const root = discoverProjectRoot(process.cwd());
            if (!root) { process.stdout.write("No .story/ project found.\n"); process.exitCode = 1; return; }
            const result = await handleJourneyCoverage(root, { phase: argv.phase as string | undefined, limit: argv.limit as number | undefined }, argv.format === "json" ? "json" : "md");
            process.stdout.write(result.output + "\n");
            if (result.exitCode) process.exitCode = result.exitCode;
          },
        )
        .command(
          "list",
          "List journeys",
          (sub) => addFormatOption(sub.option("all", { type: "boolean", default: false }).option("scope", { type: "string", choices: ["release", "after", "not-in"] })),
          (argv) => run({ all: argv.all as boolean, scope: argv.scope as string | undefined }, argv.format),
        ),
    () => undefined,
  );
}

export function registerFeedbackCommand(yargs: Argv): Argv {
  return yargs.command(
    "feedback [subcommand]",
    "Community feedback via GitHub Issues",
    (y) =>
      y
        .command(
          "list",
          "List community feedback",
          (sub) =>
            addFormatOption(sub
              .option("category", {
                type: "string",
                choices: ["bug", "feature", "idea"] as const,
                describe: "Filter by category",
              })),
          async (argv) => {
            const { handleFeedbackList } = await import("./commands/feedback.js");
            const result = await handleFeedbackList(
              { category: argv.category as "bug" | "feature" | "idea" | undefined },
              argv.format as "md" | "json",
            );
            // ISS-910: accepts --raw, so it prints through the seam.
            writeOutput(result.output, outputFormatOf(argv.format));
            if (result.exitCode) process.exitCode = result.exitCode;
          },
        )
        .command(
          "create",
          "Create new feedback (opens browser)",
          (sub) =>
            sub
              .option("title", {
                type: "string",
                demandOption: true,
                describe: "Feedback title",
              })
              .option("category", {
                type: "string",
                choices: ["bug", "feature", "idea"] as const,
                describe: "Feedback category",
              })
              .option("body", {
                type: "string",
                describe: "Feedback body",
              }),
          async (argv) => {
            const { handleFeedbackCreate } = await import("./commands/feedback.js");
            const result = await handleFeedbackCreate(
              argv.title as string,
              argv.category as string | undefined,
              argv.body as string | undefined,
            );
            process.stdout.write(result.output + "\n");
            if (result.exitCode) process.exitCode = result.exitCode;
          },
        )
        .command(
          "export",
          "Export this board's storybloq-feedback notes to a local bundle (sends nothing)",
          (sub) =>
            sub.option("skip-secrets-scan", {
              type: "boolean",
              default: false,
              describe: "Write without the gitleaks scan (stated in the bundle header)",
            }),
          async (argv) => {
            const { handleFeedbackExport } = await import("./commands/feedback.js");
            const { discoverProjectRoot } = await import("../core/project-root-discovery.js");
            const { getRunningVersion } = await import("../autonomous/version-check.js");
            const root = discoverProjectRoot(process.cwd());
            if (!root) {
              process.stdout.write("No .story/ project found.\n");
              process.exitCode = 1;
              return;
            }
            const result = await handleFeedbackExport(root, argv["skip-secrets-scan"] === true, getRunningVersion());
            process.stdout.write(result.output + "\n");
            if (result.exitCode) process.exitCode = result.exitCode;
          },
        )
        .command(
          "vote <number>",
          "Vote on feedback (opens browser)",
          (sub) =>
            sub.positional("number", {
              type: "number",
              demandOption: true,
              describe: "Issue number",
            }),
          async (argv) => {
            const { handleFeedbackVote } = await import("./commands/feedback.js");
            const result = await handleFeedbackVote(argv.number as number);
            process.stdout.write(result.output + "\n");
            if (result.exitCode) process.exitCode = result.exitCode;
          },
        ),
    async (argv) => {
      if (!argv.subcommand || argv.subcommand === "feedback") {
        const { handleFeedbackOpen } = await import("./commands/feedback.js");
        const result = await handleFeedbackOpen();
        process.stdout.write(result.output + "\n");
        if (result.exitCode) process.exitCode = result.exitCode;
      }
    },
  );
}

/**
 * T-523: the capability inventory surface.
 *
 * The write leaves discover the root themselves rather than going through
 * `runReadCommand`, matching `ruling create`: the catalog transaction takes
 * the project lock itself, so a wrapper that loaded the whole project first
 * would read a state it then has to discard.
 */
/**
 * PATH-VALUED FLAGS TAKE THE LITERAL-COMMA POLICY, id-valued flags split.
 *
 * `--entry`, `--surface-file` and `match --path` carry filesystem paths, and a
 * comma is a legal character in a filename. Splitting one would turn
 * `src/a,b.ts` into two pointers that name nothing, and it would do it
 * silently: a wrong entry point cannot go stale, so the inventory would keep
 * reporting `current` about a file it is not watching. `location` on issues
 * already uses LITERAL_DROP_BLANK for exactly this reason, so this follows the
 * shipped policy rather than inventing one.
 *
 * `--cli`, `--mcp-tool`, `--app`, `--ruling`, `--item`, `--term` and `check --stamp`
 * carry command names and ids whose charsets exclude a comma, so splitting
 * them is unambiguous and stays.
 */
export function registerCapabilityCommand(yargs: Argv): Argv {
  return yargs.command(
    "capability",
    "Inspect and maintain the capability inventory",
    (y) =>
      y
        .command(
          "list",
          "List capabilities with their effective status",
          (y2) =>
            addFormatOption(
              y2
                .option("status", { type: "string", choices: ["current", "review"], describe: "Filter by EFFECTIVE status, not the stored flag" })
                .option("skip-check", { type: "boolean", describe: "Skip the freshness check; statuses printed still include structural findings" })
                .option("digest", { type: "boolean", describe: "Only the names of entries in review, bounded" })
                .option("full", { type: "boolean", describe: "The unbounded form, the default" }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) =>
              handleCapabilityList(
                {
                  status: argv.status as string | undefined,
                  skipCheck: argv["skip-check"] as boolean | undefined,
                  digest: argv.digest as boolean | undefined,
                  full: argv.full as boolean | undefined,
                },
                ctx,
              ),
            );
          },
        )
        .command(
          "get <id>",
          "Show one capability, its contract, its entry points and its findings",
          (y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Capability ID (cap-<slug>)" })
                .option("skip-check", { type: "boolean", describe: "Skip the freshness check" }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) =>
              handleCapabilityGet(argv.id as string, { skipCheck: argv["skip-check"] as boolean | undefined }, ctx),
            );
          },
        )
        .command(
          "match",
          "Find the capabilities a task may already be covered by. Searches the INVENTORY only: no match is never evidence that no implementation exists.",
          (y2) =>
            addFormatOption(
              arrayOptions(
                y2
                  .option("title", { type: "string", describe: "Task title or one-line description" })
                  .option("phase", { type: "string", describe: "Phase ID whose items' capabilities should be included" }),
                { path: { ...LITERAL_DROP_BLANK, describe: "Repo-relative path the task touches (repeatable; a comma is legal in a path, so repeat the flag)" } },
              ),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) =>
              handleCapabilityMatch(
                {
                  paths: argv.path as string[] | undefined,
                  title: argv.title as string | undefined,
                  phaseId: argv.phase as string | undefined,
                },
                ctx,
              ),
            );
          },
        )
        .command(
          "add",
          "Add a capability. Stamps the checkpoint at HEAD, so run it when you have actually read the entry points.",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(
                y2
                  .option("id", { type: "string", demandOption: true, describe: "Capability ID (cap-<slug>)" })
                  .option("name", { type: "string", demandOption: true, describe: "Short human name" })
                  .option("summary", { type: "string", demandOption: true, describe: "One or two sentences: what this can do" })
                  .option("contract", { type: "string", demandOption: true, describe: "What it guarantees, in the terms a caller needs" })
                  .option("example", { type: "string", describe: "One concrete invocation or call site" })
                  .option("status", { type: "string", choices: ["current", "review"], describe: "Stored status flag (default: current)" })
                  .option("skip-check", { type: "boolean", describe: "Write a --cli or --mcp-tool name storybloq reference does not list (capability check still reports it)" }),
                {
                  entry: { ...LITERAL_DROP_BLANK, describe: "Repo-relative entry point, file or directory (repeatable, at least one; a comma is legal in a path, so repeat the flag)" },
                  cli: { ...SPLIT_LIST, describe: "CLI command name this is reachable through (repeatable)" },
                  // Not `--mcp`: src/cli/index.ts starts the MCP server whenever
                  // that token appears anywhere in argv, so the natural name is
                  // reserved by the entry point.
                  "mcp-tool": {
                    ...SPLIT_LIST,
                    describe: "MCP tool name this is reachable through (repeatable). Not --mcp: that flag starts the MCP server, which then waits on stdin",
                  },
                  app: { ...SPLIT_LIST, describe: "Mac app surface this is reachable through (repeatable)" },
                  "surface-file": { ...LITERAL_DROP_BLANK, describe: "Tracked file that is itself the surface (repeatable; a comma is legal in a path, so repeat the flag)" },
                  ruling: { ...SPLIT_LIST, describe: "Ruling ID that decided this (repeatable)" },
                  item: { ...SPLIT_LIST, describe: "Ticket or issue ID that built this (repeatable)" },
                  term: { ...SPLIT_LIST, describe: "Glossary term ID this defines or uses (repeatable)" },
                },
              ),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runCatalogWrite(argv, format, (root) =>
              handleCapabilityAdd(capabilityWriteInput(argv), format, root), true,
            );
          },
        )
        .command(
          "update <id>",
          "Edit a capability. Never touches the checkpoint: an edit is not an inspection.",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(
                y2
                  .positional("id", { type: "string", demandOption: true, describe: "Capability ID" })
                  .option("name", { type: "string", describe: "Short human name" })
                  .option("summary", { type: "string", describe: "One or two sentences: what this can do" })
                  .option("contract", { type: "string", describe: "What it guarantees" })
                  .option("example", { type: "string", describe: "One concrete invocation or call site" })
                  .option("status", { type: "string", choices: ["current", "review"], describe: "Stored status flag" })
                  .option("skip-check", { type: "boolean", describe: "Write a --cli or --mcp-tool name storybloq reference does not list (capability check still reports it)" }),
                {
                  entry: { ...LITERAL_DROP_BLANK, describe: "Entry points, REPLACING the current list (repeatable; a comma is legal in a path, so repeat the flag)" },
                  cli: { ...SPLIT_LIST, describe: "CLI commands, replacing the current list (repeatable)" },
                  // Not `--mcp`, for the reason given on `capability add`.
                  "mcp-tool": {
                    ...SPLIT_LIST,
                    describe: "MCP tools, replacing the current list (repeatable). Not --mcp: that flag starts the MCP server, which then waits on stdin",
                  },
                  app: { ...SPLIT_LIST, describe: "App surfaces, replacing the current list (repeatable)" },
                  "surface-file": { ...LITERAL_DROP_BLANK, describe: "Surface files, replacing the current list (repeatable; a comma is legal in a path, so repeat the flag)" },
                  ruling: { ...SPLIT_LIST, describe: "Ruling IDs, replacing the current list (repeatable)" },
                  item: { ...SPLIT_LIST, describe: "Item IDs, replacing the current list (repeatable)" },
                  term: { ...SPLIT_LIST, describe: "Term IDs, replacing the current list (repeatable)" },
                  clear: { ...SPLIT_LIST, describe: "Optional field to remove: example (repeatable)" },
                },
              ),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runCatalogWrite(argv, format, (root) =>
              handleCapabilityUpdate({ ...capabilityWriteInput(argv), id: argv.id as string }, format, root), true,
            );
          },
        )
        .command(
          "check",
          "Check every capability against HEAD, and optionally re-stamp the ones that are only stale",
          (y2) =>
            addFormatOption(
              arrayOptions(
                y2
                  .option("stamp-all", { type: "boolean", describe: "Re-stamp every entry whose only findings are freshness findings" })
                  .option("clear-pending", { type: "boolean", describe: "Clear the pending note in the same write as the stamp (a stamp alone is refused while a note is set)" })
                  .option("fetch", { type: "boolean", describe: "Let git fetch a partial clone's missing trees from its promisor remote for the freshness diff (git terminal prompts disabled)" }),
                { stamp: { ...SPLIT_LIST, describe: "Capability ID to re-stamp after re-reading it (repeatable)" } },
              ),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            // `check` needs both a root for the write and ctx.state for item
            // resolution, so it runs through the read pipeline and does its
            // write from inside the handler.
            const stamping = argv["stamp-all"] === true || ((argv.stamp as string[] | undefined) ?? []).length > 0;
            await runReadCommand(format, async (ctx) => {
              const result = await handleCapabilityCheck(
                {
                  stamp: argv.stamp as string[] | undefined,
                  stampAll: argv["stamp-all"] as boolean | undefined,
                  clearPending: argv["clear-pending"] as boolean | undefined,
                  fetch: argv.fetch as boolean | undefined,
                },
                format,
                ctx.root,
                ctx,
              );
              // T-528: only a stamp writes; a plain check leaves the projection alone.
              if (stamping && (result.exitCode ?? ExitCode.OK) === ExitCode.OK) {
                await (await import("./commands/projection.js")).refreshProjectionAfterWrite(ctx.root);
              }
              return result;
            });
          },
        )
        .command(
          "defer <id>",
          "Record work owed on a capability without doing it: sets a pending note and the review flag, touches nothing else, runs no check",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Capability ID" })
                .option("note", { type: "string", demandOption: true, describe: "One sentence naming the owed work" })
                .option("issue", { type: "string", describe: "Follow-up issue that owns the work (must exist)" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            // Through the read pipeline for ctx.state (the --issue lookup); the
            // write happens inside the handler, as `check` does it.
            await runReadCommand(format, async (ctx) => {
              const result = await runBoardWrite(argv, format, async () => handleCapabilityDefer(
                { id: argv.id as string, note: argv.note as string, issue: argv.issue as string | undefined },
                format,
                ctx.root,
                ctx,
              ));
              if ((result.exitCode ?? ExitCode.OK) === ExitCode.OK) {
                await (await import("./commands/projection.js")).refreshProjectionAfterWrite(ctx.root);
              }
              return result;
            });
          },
        )
        .command(
          "restore <id>",
          "Restore one capability entry to its projection at --from, refused unless it still matches its projection at --expect",
          (y: Argv) => addCommitOption(((y2) => addRestoreOptions(y2.positional("id", { type: "string", demandOption: true, describe: "Capability ID" })))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runCatalogWrite(argv, format, (root) =>
              handleCapabilityRestore({ id: argv.id as string, from: argv.from as string, expect: argv.expect as string }, format, root), true,
            );
          },
        ),
  );
}

/** `--from` and `--expect`, shared by the three restore commands (T-526, D4). */
function addRestoreOptions<T>(y: Argv<T>) {
  return addFormatOption(
    y
      .option("from", { type: "string", demandOption: true, describe: "Commit whose projection of the record is restored" })
      .option("expect", { type: "string", demandOption: true, describe: "Commit whose projection the record must still match; refused otherwise" }),
  );
}

/** Flag-to-input mapping shared by `capability add` and `capability update`. */
function capabilityWriteInput(argv: Record<string, unknown>): CapabilityWriteInput {
  return {
    id: argv.id as string,
    name: argv.name as string | undefined,
    summary: argv.summary as string | undefined,
    entryPoints: argv.entry as string[] | undefined,
    contract: argv.contract as string | undefined,
    example: argv.example as string | undefined,
    cli: argv.cli as string[] | undefined,
    mcp: argv["mcp-tool"] as string[] | undefined,
    app: argv.app as string[] | undefined,
    files: argv["surface-file"] as string[] | undefined,
    rulings: argv.ruling as string[] | undefined,
    items: argv.item as string[] | undefined,
    terms: argv.term as string[] | undefined,
    status: argv.status as string | undefined,
    skipCheck: argv["skip-check"] as boolean | undefined,
    clear: argv.clear as string[] | undefined,
  };
}

/** Root discovery plus the error mapping every catalog write shares: capabilities and terms both. */
async function runCatalogWrite(
  argv: BoardWriteArgv,
  format: ReturnType<typeof parseOutputFormat>,
  run: (root: string) => Promise<{ output: string; exitCode?: number }>,
  /** T-528: the capability and term families regenerate the decisions projection after a successful write. */
  refreshProjection = false,
): Promise<void> {
  const { formatError, ExitCode } = await import("../core/output-formatter.js");
  const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
  if (!root) {
    writeOutput(formatError("not_found", "No .story/ project found.", format), format);
    process.exitCode = ExitCode.USER_ERROR;
    return;
  }
  try {
    const result = await runBoardWrite(argv, format, () => run(root));
    writeOutput(result.output, format);
    process.exitCode = result.exitCode ?? ExitCode.OK;
    if (refreshProjection && process.exitCode === ExitCode.OK) {
      await (await import("./commands/projection.js")).refreshProjectionAfterWrite(root);
    }
  } catch (err: unknown) {
    if (err instanceof CliValidationError) {
      writeOutput(formatError(err.code, err.message, format), format);
      process.exitCode = ExitCode.USER_ERROR;
      return;
    }
    const { CatalogLoadError } = await import("../core/catalog.js");
    if (err instanceof CatalogLoadError) {
      writeOutput(formatError("io_error", err.message, format), format);
      process.exitCode = ExitCode.USER_ERROR;
      return;
    }
    const { ProjectLoaderError } = await import("../core/errors.js");
    if (err instanceof ProjectLoaderError) {
      writeOutput(formatError(err.code, err.message, format), format);
      process.exitCode = ExitCode.USER_ERROR;
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    writeOutput(formatError("io_error", message, format), format);
    process.exitCode = ExitCode.USER_ERROR;
  }
}

/**
 * T-524: the glossary surface.
 *
 * ADVISORY, AND THE REGISTRATION SHOWS IT (G-A). `match` is a read command
 * that prints and exits; nothing here consults the glossary to decide whether
 * to accept another command's input, and no flag anywhere else in this file
 * takes a term.
 *
 * SAME COMMA POLICY AS THE INVENTORY, applied to the values this surface has.
 * `--alias` carries a word or a short phrase written by a human, and a comma
 * is legal inside one, so it takes the literal policy: splitting `hands, the
 * cheap tier` into two aliases would invent one nobody wrote and then own the
 * word. `--capability` and `--ruling` carry ids whose charsets exclude a
 * comma, so splitting them is unambiguous.
 */
export function registerTermCommand(yargs: Argv): Argv {
  return yargs.command(
    "term",
    "Read and maintain the glossary: what a word means here, and what it is not",
    (y) =>
      y
        .command(
          "list",
          "List the glossary. Advisory: nothing renames or refuses on a term.",
          (y2) =>
            addFormatOption(
              y2
                .option("core", { type: "boolean", describe: "Only the entries marked core" })
                .option("thin", { type: "boolean", describe: "Only the entries missing a distinction or a capability link" })
                .option("digest", { type: "boolean", describe: "The bounded one-line form /story loads: names only, core-first over the cap" }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) =>
              handleTermList(
                {
                  core: argv.core as boolean | undefined,
                  thin: argv.thin as boolean | undefined,
                  digest: argv.digest as boolean | undefined,
                },
                ctx,
              ),
            );
          },
        )
        .command(
          "get <id>",
          "Show one term: its definition, the distinction that matters, and what it links to",
          (y2) => addFormatOption(y2.positional("id", { type: "string", demandOption: true, describe: "Term ID (term-<slug>)" })),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) => handleTermGet(argv.id as string, ctx));
          },
        )
        .command(
          "match",
          "Which glossary terms appear in a piece of text. Whole-word and case-insensitive; a match SUGGESTS a term and changes nothing.",
          (y2) =>
            addFormatOption(
              y2.option("text", { type: "string", demandOption: true, describe: "The text to search, normally an item's title and description" }),
            ),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) => handleTermMatch(argv.text as string, ctx));
          },
        )
        .command(
          "check",
          "Check every term's capability and ruling links, and flag the entries that are thin",
          (y2) => addFormatOption(y2),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runReadCommand(format, (ctx) => handleTermCheck(ctx));
          },
        )
        .command(
          "add",
          "Add a term. One word belongs to one entry, so a name another entry already owns is refused.",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(
                y2
                  .option("id", { type: "string", demandOption: true, describe: "Term ID (term-<slug>)" })
                  .option("term", { type: "string", demandOption: true, describe: "The canonical term" })
                  .option("definition", { type: "string", demandOption: true, describe: "One sentence: what it means here" })
                  .option("distinction", { type: "string", describe: "One sentence: what it is NOT, or what it differs from" })
                  .option("core", { type: "boolean", describe: "Eligible for the digest when the glossary is over its cap" })
                  .option("added-by", { type: "string", describe: "Who filed it" }),
                {
                  alias: { ...LITERAL_DROP_BLANK, describe: "Another name for this term (repeatable; a comma is legal in a phrase, so repeat the flag)" },
                  capability: { ...SPLIT_LIST, describe: "Capability ID this term belongs to (repeatable)" },
                  ruling: { ...SPLIT_LIST, describe: "Ruling ID that settled this term (repeatable)" },
                },
              ),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runCatalogWrite(argv, format, (root) => handleTermAdd(termWriteInput(argv), format, root), true);
          },
        )
        .command(
          "update <id>",
          "Edit a term. Supplied list flags replace the stored lists.",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              arrayOptions(
                y2
                  .positional("id", { type: "string", demandOption: true, describe: "Term ID" })
                  .option("term", { type: "string", describe: "The canonical term" })
                  .option("definition", { type: "string", describe: "One sentence: what it means here" })
                  .option("distinction", { type: "string", describe: "One sentence: what it is NOT" })
                  .option("core", { type: "boolean", describe: "Mark or unmark as core" })
                  .option("added-by", { type: "string", describe: "Who filed it" })
                  .option("clear-pending", { type: "boolean", describe: "Clear the pending note set by term defer" }),
                {
                  alias: { ...LITERAL_DROP_BLANK, describe: "Aliases, REPLACING the current list (repeatable; a comma is legal in a phrase, so repeat the flag)" },
                  capability: { ...SPLIT_LIST, describe: "Capability IDs, replacing the current list (repeatable)" },
                  ruling: { ...SPLIT_LIST, describe: "Ruling IDs, replacing the current list (repeatable)" },
                  clear: { ...SPLIT_LIST, describe: "Optional field to remove: distinction, addedBy (repeatable)" },
                },
              ),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runCatalogWrite(argv, format, (root) =>
              handleTermUpdate({ ...termWriteInput(argv), id: argv.id as string, clearPending: argv["clear-pending"] as boolean | undefined, clear: argv.clear as string[] | undefined }, format, root), true,
            );
          },
        )
        .command(
          "defer <id>",
          "Record work owed on a term without doing it: sets a pending note, touches nothing else",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Term ID" })
                .option("note", { type: "string", demandOption: true, describe: "One sentence naming the owed work" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runCatalogWrite(argv, format, (root) => handleTermDefer({ id: argv.id as string, note: argv.note as string }, format, root), true);
          },
        )
        .command(
          "restore <id>",
          "Restore one term to its projection at --from, refused unless it still matches its projection at --expect",
          (y: Argv) => addCommitOption(((y2) => addRestoreOptions(y2.positional("id", { type: "string", demandOption: true, describe: "Term ID" })))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runCatalogWrite(argv, format, (root) =>
              handleTermRestore({ id: argv.id as string, from: argv.from as string, expect: argv.expect as string }, format, root), true,
            );
          },
        )
        .command(
          "remove <id>",
          "Remove a term. Refused while any capability references it: the other file is never edited to make this possible.",
          (y: Argv) => addCommitOption(((y2) => addFormatOption(y2.positional("id", { type: "string", demandOption: true, describe: "Term ID" })))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            await runCatalogWrite(argv, format, (root) => handleTermRemove(argv.id as string, format, root), true);
          },
        ),
  );
}

/** Flag-to-input mapping shared by `term add` and `term update`. */
function termWriteInput(argv: Record<string, unknown>): TermWriteInput {
  return {
    id: argv.id as string,
    term: argv.term as string | undefined,
    aliases: argv.alias as string[] | undefined,
    definition: argv.definition as string | undefined,
    distinction: argv.distinction as string | undefined,
    capabilities: argv.capability as string[] | undefined,
    rulings: argv.ruling as string[] | undefined,
    core: argv.core as boolean | undefined,
    addedBy: argv["added-by"] as string | undefined,
  };
}

// ---------------------------------------------------------------------------
// ledger (T-526, D4)
// ---------------------------------------------------------------------------

export function registerLedgerCommand(yargs: Argv): Argv {
  return yargs.command("ledger", "Single-record ledger operations", (y) =>
    y
      .command(
        "restore <path>",
        "Restore one ruling, note or issue file to its bytes at --from, refused unless it still matches its projection at --expect",
        (y: Argv) => addCommitOption(((y2) =>
          addRestoreOptions(
            y2.positional("path", { type: "string", demandOption: true, describe: "Repo-relative path: .story/<rulings|notes|issues>/<id>.json" }),
          ))(y)),
        async (argv) => {
          const format = parseOutputFormat(argv.format);
          await runCatalogWrite(argv, format, (root) =>
            handleLedgerRestore({ path: argv.path as string, from: argv.from as string, expect: argv.expect as string }, format, root),
          );
        },
      )
      .demandCommand(1, "Specify a ledger subcommand: restore"),
  );
}

// ---------------------------------------------------------------------------
// brief (T-526)
// ---------------------------------------------------------------------------

export function registerBriefCommand(yargs: Argv): Argv {
  return yargs.command(
    "brief <id>",
    "The context brief for a ticket or issue: its binding rulings, suggested rulings, capabilities, terms, and what discovery could not see. Read-only; suggestions bind nothing.",
    (y: Argv) => addCommitOption(((y) =>
      addFormatOption(
        y
          .positional("id", { type: "string", demandOption: true, describe: "Ticket or issue ID (with --rebase, the item whose manifest is rebased)" })
          .option("budget", { type: "number", describe: "Byte budget for the rendered brief (default 16000)" })
          .option("rebase", { type: "string", describe: "Session ID: adopt that session's latest provisional context manifest for <id> after recovery" })
          .option("reason", { type: "string", describe: "With --rebase: why the provisional context is being adopted (required)" })
          .option("by", { type: "string", describe: "With --rebase: who is adopting it", default: "cli" }),
      ))(y)),
    async (argv) => {
      const format = parseOutputFormat(argv.format);
      if (argv.rebase !== undefined) {
        await runCatalogWrite(argv, format, (root) =>
          handleBriefRebase(
            { sessionId: argv.rebase as string, item: argv.id as string, reason: (argv.reason as string | undefined) ?? "", by: argv.by as string },
            format,
            root,
          ),
        );
        return;
      }
      await runReadCommand(format, (ctx) => handleBrief(argv.id as string, { budget: argv.budget }, ctx));
    },
  );
}

// ---------------------------------------------------------------------------
// checkpoint (T-537)
// ---------------------------------------------------------------------------

async function runCheckpointCommand(argv: BoardWriteArgv, format: RulingOutputFormat, fn: (root: string) => Promise<RulingCommandResult>): Promise<void> {
  const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
  if (!root) {
    writeOutput(formatError("not_found", "No .story/ project found.", format), format);
    process.exitCode = ExitCode.USER_ERROR;
    return;
  }
  try {
    const result = await runBoardWrite(argv, format, () => fn(root));
    writeOutput(result.output, format);
    process.exitCode = result.exitCode ?? ExitCode.OK;
  } catch (err: unknown) {
    const { ProjectLoaderError } = await import("../core/errors.js");
    if (err instanceof CliValidationError || err instanceof ProjectLoaderError) {
      writeOutput(formatError(err.code, err.message, format), format);
    } else {
      writeOutput(formatError("io_error", err instanceof Error ? err.message : String(err), format), format);
    }
    process.exitCode = ExitCode.USER_ERROR;
  }
}

/** The state a lifecycle change names, as `checkpoint list` prints it. */
function expectedOptions<T>(y: Argv<T>) {
  return y
    .option("generation", { type: "number", demandOption: true, describe: "The checkpoint generation you last saw" })
    .option("revision", { type: "number", demandOption: true, describe: "The checkpoint revision you last saw" })
    .option("digest", { type: "string", demandOption: true, describe: "The checkpoint digest you last saw" })
    .option("actor", { type: "string", describe: "Who is acting (defaults to the configured actor)" });
}

function contentOptions<T>(y: Argv<T>, required: boolean) {
  return y
    .option("kind", { type: "string", choices: ["decision", "acceptance"], demandOption: required, describe: "decision (a question) or acceptance (criteria)" })
    .option("question", { type: "string", describe: "The question a decision asks the owner" })
    .option("criteria", { type: "string", describe: "What an acceptance checks" })
    .option("recommendation", { type: "string", describe: "What you recommend the owner answer (ISS-1436)" })
    .option("default-on-silence", { type: "string", describe: "The response recorded if the owner does not answer by --due and the default is applied" })
    .option("due", { type: "string", describe: "When the owner's answer is due: ISO 8601 with an explicit offset, e.g. 2026-12-31T17:00:00Z" });
}

/** ISS-1436: `checkpoint change` clears a guidance field by name; an omitted one keeps its value. */
function clearOptions(y: Argv): Argv {
  return y
    .option("clear-recommendation", { type: "boolean", describe: "Remove the recommendation" })
    .option("clear-default-on-silence", { type: "boolean", describe: "Remove the default-on-silence response" })
    .option("clear-due", { type: "boolean", describe: "Remove the due date" });
}

/** The guidance a change carries: a value sets, a --clear-* flag sends null, neither keeps the field. */
const changeGuidanceOf = (argv: Record<string, unknown>) => {
  const out: { recommendation?: string | null; defaultOnSilence?: string | null; dueAt?: string | null } = {};
  for (const [flag, key] of [["recommendation", "recommendation"], ["default-on-silence", "defaultOnSilence"], ["due", "dueAt"]] as const) {
    const value = argv[flag] as string | undefined;
    if (argv[`clear-${flag}`] === true) {
      if (value !== undefined) throw new CliValidationError("invalid_input", `Give --${flag} or --clear-${flag}, not both`);
      out[key] = null;
    } else if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
};

/**
 * The --evidence-ref spec each content-taking checkpoint command registers in
 * its own builder: the ISS-886 coverage gate names a registration only inside
 * a .command() builder (ISS-1343).
 */
const EVIDENCE_REF = { ...SPLIT_LIST, describe: "References the owner reviews (paths, URLs, ids)" } as const;

const contentOf = (argv: Record<string, unknown>) => ({
  kind: argv.kind as string | undefined,
  question: argv.question as string | undefined,
  criteria: argv.criteria as string | undefined,
  evidenceRefs: (argv["evidence-ref"] as string[] | undefined) ?? [],
  recommendation: argv.recommendation as string | undefined,
  defaultOnSilence: argv["default-on-silence"] as string | undefined,
  dueAt: argv.due as string | undefined,
});

const expectedOf = (argv: Record<string, unknown>) => ({
  generation: argv.generation as number,
  revision: argv.revision as number,
  digest: argv.digest as string,
  actor: argv.actor as string | undefined,
});

export function registerCheckpointCommand(yargs: Argv): Argv {
  return yargs.command(
    "checkpoint",
    "Owner checkpoints: decisions and acceptances only the owner answers",
    (y) =>
      y
        .command(
          "enable",
          "Turn owner checkpoints on for this project (stamps schemaVersion 4; 5 with --immutable-evidence)",
          (y: Argv) => addCommitOption(((y2) => addFormatOption(
            y2.option("immutable-evidence", { type: "boolean", describe: "Also allow checkpoints whose evidence is stored as content-addressed revisions (stamps schemaVersion 5)" }),
          ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const { handleCheckpointEnable } = await import("./commands/checkpoint.js");
            await runCheckpointCommand(argv, format, (root) => handleCheckpointEnable(format, root, { immutableEvidence: argv["immutable-evidence"] === true }));
          },
        )
        .command(
          "create",
          "Create a ticket that is an owner checkpoint",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(arrayOptions(
              contentOptions(y2, true)
                .option("title", { type: "string", demandOption: true, describe: "Ticket title" })
                .option("owner", { type: "string", demandOption: true, describe: "Who answers the checkpoint" })
                .option("phase", { type: "string", describe: "Phase ID" })
                .option("description", { type: "string", describe: "Ticket description" })
                .option("parent-ticket", { type: "string", describe: "Parent ticket ID" })
                .option("evidence-mode", { type: "string", choices: ["immutable"], describe: "immutable: evidence is added with `checkpoint evidence` and a resolve must name one of its revisions (needs `checkpoint enable --immutable-evidence`)" })
                .option("actor", { type: "string", describe: "Who is acting (defaults to the configured actor)" }),
              { "evidence-ref": EVIDENCE_REF, "blocked-by": { ...SPLIT_LIST, describe: "IDs of blocking tickets" } },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const { handleCheckpointCreate } = await import("./commands/checkpoint.js");
            await runCheckpointCommand(argv, format, (root) => handleCheckpointCreate({
              ...contentOf(argv),
              title: argv.title as string,
              owner: argv.owner as string,
              phase: (argv.phase as string | undefined) ?? null,
              description: argv.description as string | undefined,
              parentTicket: argv["parent-ticket"] as string | undefined,
              blockedBy: argv["blocked-by"] as string[] | undefined,
              actor: argv.actor as string | undefined,
              evidenceMode: argv["evidence-mode"] as string | undefined,
            }, format, root));
          },
        )
        .command(
          "attach <id>",
          "Make an open, unclaimed ticket an owner checkpoint",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(arrayOptions(
              contentOptions(y2, true)
                .positional("id", { type: "string", demandOption: true, describe: "Ticket ID" })
                .option("owner", { type: "string", demandOption: true, describe: "Who answers the checkpoint" })
                .option("evidence-mode", { type: "string", choices: ["immutable"], describe: "immutable: evidence is added with `checkpoint evidence` and a resolve must name one of its revisions (needs `checkpoint enable --immutable-evidence`)" })
                .option("actor", { type: "string", describe: "Who is acting (defaults to the configured actor)" }),
              { "evidence-ref": EVIDENCE_REF },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const { handleCheckpointAttach } = await import("./commands/checkpoint.js");
            await runCheckpointCommand(argv, format, (root) =>
              handleCheckpointAttach(argv.id as string, {
                ...contentOf(argv),
                owner: argv.owner as string,
                actor: argv.actor as string | undefined,
                evidenceMode: argv["evidence-mode"] as string | undefined,
              }, format, root));
          },
        )
        .command(
          "evidence <id>",
          "Add an evidence revision to an immutable checkpoint (copied, content-addressed; an earlier answer no longer counts)",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              expectedOptions(y2)
                .positional("id", { type: "string", demandOption: true, describe: "Checkpoint ticket ID" })
                .option("file", { type: "string", demandOption: true, describe: "The evidence file, inside the project; it is copied, never moved" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const { resolve: resolvePath } = await import("node:path");
            const { handleCheckpointEvidence } = await import("./commands/checkpoint.js");
            await runCheckpointCommand(argv, format, (root) =>
              handleCheckpointEvidence(argv.id as string, { ...expectedOf(argv), file: resolvePath(process.cwd(), argv.file as string) }, format, root));
          },
        )
        .command(
          "resolve <id>",
          "Answer a checkpoint at the state you reviewed",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(arrayOptions(
              expectedOptions(y2)
                .positional("id", { type: "string", demandOption: true, describe: "Checkpoint ticket ID" })
                .option("response", { type: "string", describe: "The owner's answer (required unless --by-default)" })
                .option("by-default", { type: "boolean", describe: "Apply the checkpoint's --default-on-silence once its --due time is reached (ISS-1436); takes no --response" })
                .option("artifact-ref", { type: "string", describe: "The reviewed artifact (required for an acceptance)" })
                .option("ruling", { type: "string", choices: ["owner-direct", "owner-via-manager-with-owner-veto", "manager-delegated"], describe: "Also record the response as an accepted ruling with this attribution, in one transaction" })
                .option("client-task-id", { type: "string", describe: "Caller identity for the ruling, if not inferable from the environment" })
                .option("context", { type: "string", describe: "The ruling's context; a decision's question by default" })
                .option("as-question", { type: "boolean", describe: "--no-as-question records text that reads as a question" })
                .option("supersedes", { type: "string", describe: "Local ruling the ruling replaces" })
                .options(RULING_RELATION_OPTIONS),
              { extends: { ...SPLIT_LIST, describe: "Local ruling this adds to (repeatable)" }, "ruling-scope-tag": { ...SPLIT_LIST, describe: "Scope tags for that ruling" } },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const { handleCheckpointResolve } = await import("./commands/checkpoint.js");
            await runCheckpointCommand(argv, format, (root) => handleCheckpointResolve(argv.id as string, {
              ...expectedOf(argv),
              response: argv.response as string | undefined,
              byDefault: argv["by-default"] === true,
              artifactRef: argv["artifact-ref"] as string | undefined,
              rulingAttribution: argv.ruling as string | undefined,
              rulingScopeTags: argv["ruling-scope-tag"] as string[] | undefined,
              clientTaskId: argv["client-task-id"] as string | undefined,
              context: argv.context as string | undefined,
              asQuestion: argv["as-question"] as boolean | undefined,
              supersedes: argv.supersedes as string | undefined,
              ...relationArgs(argv),
            }, format, root));
          },
        )
        .command(
          "change <id>",
          "Change what a checkpoint asks; an earlier answer no longer counts",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(arrayOptions(
              clearOptions(contentOptions(expectedOptions(y2), true)).positional("id", { type: "string", demandOption: true, describe: "Checkpoint ticket ID" }),
              { "evidence-ref": EVIDENCE_REF },
            )))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const { handleCheckpointChange } = await import("./commands/checkpoint.js");
            await runCheckpointCommand(argv, format, (root) => handleCheckpointChange(argv.id as string, { ...expectedOf(argv), ...contentOf(argv), ...changeGuidanceOf(argv) }, format, root));
          },
        )
        .command(
          "reopen <id>",
          "Withdraw a checkpoint's answer; it is kept in history",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              expectedOptions(y2)
                .positional("id", { type: "string", demandOption: true, describe: "Checkpoint ticket ID" })
                .option("reason", { type: "string", describe: "Why it is reopened" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const { handleCheckpointReopen } = await import("./commands/checkpoint.js");
            await runCheckpointCommand(argv, format, (root) =>
              handleCheckpointReopen(argv.id as string, { ...expectedOf(argv), reason: argv.reason as string | undefined }, format, root));
          },
        )
        .command(
          "retire <id>",
          "Retire a checkpoint that is no longer needed; its dependents are released",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              expectedOptions(y2)
                .positional("id", { type: "string", demandOption: true, describe: "Checkpoint ticket ID" })
                .option("reason", { type: "string", demandOption: true, describe: "Why it is retired" }),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const { handleCheckpointRetire } = await import("./commands/checkpoint.js");
            await runCheckpointCommand(argv, format, (root) =>
              handleCheckpointRetire(argv.id as string, { ...expectedOf(argv), reason: argv.reason as string | undefined }, format, root));
          },
        )
        .command(
          "resolve-conflict <id>",
          "Settle a merge conflict on a checkpoint (the selected approval is displaced; the other side is kept in history)",
          (y: Argv) => addCommitOption(((y2) =>
            addFormatOption(
              y2
                .positional("id", { type: "string", demandOption: true, describe: "Checkpoint ticket ID" })
                .option("use", { type: "string", choices: ["ours", "theirs"], describe: "Take one side" })
                .option("field", { type: "string", describe: "One conflicted field (or _entity)" })
                .option("value", { type: "string", describe: "A JSON value to use instead of either side" })
                .option("actor", { type: "string", describe: "Who is acting (defaults to the configured actor)" })
                .conflicts("use", "value"),
            ))(y)),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const { handleCheckpointResolveConflict } = await import("./commands/checkpoint.js");
            await runCheckpointCommand(argv, format, async (root) => {
              let value: unknown;
              if (argv.value !== undefined) {
                try {
                  value = JSON.parse(argv.value as string);
                } catch {
                  throw new CliValidationError("invalid_input", "--value must be JSON");
                }
              }
              return handleCheckpointResolveConflict(argv.id as string, {
                use: argv.use as "ours" | "theirs" | undefined,
                field: argv.field as string | undefined,
                ...(argv.value !== undefined ? { value } : {}),
                actor: argv.actor as string | undefined,
              }, format, root);
            });
          },
        )
        .command(
          "list",
          "List owner checkpoints with the state each change must name",
          (y2) => addFormatOption(y2.option("state", { type: "string", choices: ["pending", "approved", "retired", "unrecognized"], describe: "Only this state" })),
          async (argv) => {
            const format = parseOutputFormat(argv.format);
            const { handleCheckpointList } = await import("./commands/checkpoint.js");
            await runReadCommand(format, async () => {
              const root = (await import("../core/project-root-discovery.js")).discoverProjectRoot();
              if (!root) throw new CliValidationError("not_found", "No .story/ project found.");
              return handleCheckpointList(format, root, { state: argv.state as string | undefined });
            });
          },
        )
        .demandCommand(1, "Specify a checkpoint subcommand: enable, create, attach, evidence, resolve, change, reopen, retire, resolve-conflict, list")
        .strict(),
    () => {},
  );
}
