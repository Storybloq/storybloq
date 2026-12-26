import { ledgerOptions, ledgerState, withLedgerState } from "../../core/ledger-state.js";
import { proseFields, scanProseHygiene } from "../../core/command-hygiene.js";
import { stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  withProjectLock,
  runTransactionUnlocked,
  prepareTicketWrite,
  prepareIssueWrite,
  resolveActor,
  TransactionCommittedUnconfirmedError,
  TransactionRecoveryPendingError,
} from "../../core/project-loader.js";
import {
  loadRulingsSafe,
  loadUpwardBoard,
  writeRulingUnlocked,
  prepareRulingWrite,
} from "../../core/ruling-loader.js";
import { isIssueShapedRef, isTicketShapedRef } from "../../core/review-coverage.js";
import { resolveOrchestratorRoot } from "../../federation/resolver.js";
import { preflightCrossBoardCites, nodeCiteCommands, type NodeCiteTarget } from "../../core/cross-board-cites.js";
import { formatRulingCurrentMd, rulingCurrent } from "../../core/ruling-current.js";
import { prepareRulingAnswersUnlocked, rulingInputForAnswers, type CheckpointAnswer } from "../../core/checkpoint-lifecycle.js";
import type { ProjectState } from "../../core/project-state.js";
import {
  buildCitationResolutionContext,
  buildSuccessorIndex,
  endingMapFor,
  extendedByFor,
  resolveCitation,
  type CitationResolution,
  validateAcceptCandidate,
  validateSupersedeCandidate,
} from "../../core/ruling.js";
import {
  classifyLifecycle,
  displayStateOf,
  endingEvidenceProblems,
  endingOf,
  todayUtc,
  isEffectivelyAccepted,
  lifecycleOf,
  makeAcceptance,
  payloadDigest,
  proposalsAgainst,
  type RulingLifecycle,
} from "../../core/ruling-lifecycle.js";
import { formatDecisionsListing } from "../../core/decisions-listing.js";
import { recordPrimaryTarget } from "../../core/board-write-recorder.js";
import { generateCanonicalId } from "../../core/canonical-id.js";
import { ownerTaskForCurrentClient } from "../../autonomous/client-profile.js";
import { summarizeZodIssues, describeSchemaIssues } from "../../core/zod-issues.js";
import {
  RulingSchema,
  RULING_ATTRIBUTIONS,
  type Ruling,
  type RulingAttribution,
  type RulingEndingKind,
} from "../../models/ruling.js";
import { DateSchema, type OwnerTaskLike } from "../../models/types.js";
import type { Ticket } from "../../models/ticket.js";
import type { Issue } from "../../models/issue.js";
import {
  formatRuling,
  formatRulingList,
  formatRulingCreateResult,
  formatRulingSupersedeResult,
  formatRulingProposeResult,
  formatRulingAcceptResult,
  formatRulingWithdrawResult,
  formatRulingEndingResult,
  formatError,
  successEnvelope,
  ExitCode,
} from "../../core/output-formatter.js";
import { CliValidationError } from "../helpers.js";
import { isTeamModeConfig, RULING_LIFECYCLE_MIN_CLI_VERSION } from "../../core/team-capabilities.js";
import { rulingLifecycleReadiness } from "../../core/team-setup.js";
import type { Config } from "../../models/config.js";
import type { CommandContext, CommandResult } from "../types.js";
import type { OutputFormat } from "../../models/types.js";
import {
  checkGraph,
  checkRelations,
  checkRootScan,
  checkRulingText,
  overlapCandidates,
  relationChoice,
  rootViewOf,
  storedRelation,
  type RelationChoice,
  type RelationInput,
  type RootView,
} from "../../core/ruling-gates.js";
import type { CitationResolutionContext } from "../../core/ruling.js";

function requireCallerIdentity(clientTaskId: string | undefined): OwnerTaskLike {
  const ownerTask = ownerTaskForCurrentClient(clientTaskId ?? null);
  if (!ownerTask) {
    throw new CliValidationError(
      "invalid_input",
      "Cannot resolve caller identity for this ruling action; run inside a supported client session or pass clientTaskId",
    );
  }
  return { client: ownerTask.client, id: ownerTask.id };
}

/** T-522: the four narrative flags, shared by create, supersede and propose. */
export interface NarrativeArgs {
  context?: string;
  alternatives?: string;
  consequences?: string;
  reconsiderWhen?: string;
  /** T-567: false skips only the question-shape check. Never stored. */
  asQuestion?: boolean;
}

function narrativeFrom(args: NarrativeArgs): Ruling["narrative"] | undefined {
  const n: Record<string, string> = {};
  for (const key of ["context", "alternatives", "consequences", "reconsiderWhen"] as const) {
    const v = args[key];
    if (typeof v === "string" && v.length > 0) n[key] = v;
  }
  return Object.keys(n).length > 0 ? n : undefined;
}

export const RULING_LIFECYCLES: readonly RulingLifecycle[] = ["proposed", "accepted", "withdrawn", "superseded", "quarantined", "conflicted"];

/**
 * T-567: the list filter vocabulary. Every T-522 value keeps its meaning
 * (`accepted` still includes an accepted ruling that has since ended); the
 * new ones are `current` (binding and not ended), `spent`, `expired` and
 * `all`. With no filter the list hides spent and expired rulings; any
 * explicit filter shows exactly what it names.
 */
export const RULING_LIST_FILTERS = [...RULING_LIFECYCLES, "current", "spent", "expired", "all"] as const;
export type RulingListFilter = (typeof RULING_LIST_FILTERS)[number];

/**
 * T-522 plan section 8: in a team-mode project EVERY ruling write (all of
 * them produce 1.16 records) refuses until `team setup` has raised the fence
 * to 1.16.0 and written the rulings merge attribute. Reads are never refused.
 * Checked inside the lock, against the config the lock loaded.
 *
 * Ordering note: `withProjectLock` finishes any interrupted transaction whose
 * commit had already begun BEFORE it hands the config to this callback. That
 * is forward-only recovery of a write that was accepted while the project was
 * ready (every lock holder performs it, a ticket update included), not a new
 * ruling write, so this precondition deliberately does not gate it: refusing
 * would strand a half-renamed commit for the next unrelated command to finish.
 */
function assertRulingWritesEnabled(config: Config, root: string, rulingId: string): void {
  if (!isTeamModeConfig(config)) return;
  const readiness = rulingLifecycleReadiness(join(root, ".story"), config.team?.minCliVersion, rulingId);
  if (readiness.fenceOk && readiness.attributeOk && readiness.registration.ok) return;
  const gaps: string[] = [];
  if (!readiness.fenceOk) gaps.push(`team.minCliVersion is ${config.team?.minCliVersion ?? "unset"}, below ${RULING_LIFECYCLE_MIN_CLI_VERSION}`);
  if (!readiness.attributeOk) gaps.push(`git does not resolve \`merge=storybloq-json\` for .story/rulings/${rulingId}.json (\`.story/.gitattributes\` needs the \`rulings/*.json merge=storybloq-json\` line, unoverridden)`);
  else if (!readiness.registration.ok) gaps.push(readiness.registration.message);
  throw new CliValidationError(
    "conflict",
    `Ruling writes are disabled in this team project until \`storybloq team setup\` enables 1.16 rulings (${gaps.join("; ")}). Run it on a ${RULING_LIFECYCLE_MIN_CLI_VERSION}+ CLI; reads are unaffected.`,
  );
}

function validateOrThrow(candidate: unknown): Ruling {
  const result = RulingSchema.safeParse(candidate);
  if (!result.success) {
    const issues = summarizeZodIssues(result.error);
    throw new CliValidationError("invalid_input", describeSchemaIssues(issues, result.error.issues.length));
  }
  return result.data;
}

// --- Read handlers ---
// Rulings are deliberately NOT part of `ctx.state` (mirrors arrangements,
// T-473 binding item 2): both read handlers call the fail-safe loader
// directly.

/**
 * T-567 round 1 (F1, F8): whether a resolution verifies that `id` is the head
 * of its own chain. "live" binds now; "date-ended" is a head whose only ending
 * is derived from expiresOn (it may still record that ending); null is
 * anything else: superseded, ended by record, or unverifiable.
 */
function verifiedHeadOf(res: CitationResolution, id: string): "live" | "date-ended" | null {
  if (res.status === "resolved") return !res.stale && res.current.id === id ? "live" : null;
  if (res.status === "ended") return res.head.id === id && res.ending.source === "date" ? "date-ended" : null;
  return null;
}

export function handleRulingList(
  filters: { scopeTag?: string; superseded?: boolean; status?: string },
  ctx: CommandContext,
): CommandResult {
  const local = listOneBoard(filters, ctx.root, ctx.format, [...ctx.state.tickets, ...ctx.state.issues]);
  // ISS-1429: from a linked node, the root board's rulings follow the local
  // ones, labelled. No recorded pointer: the output is exactly as before.
  const pointer = resolveOrchestratorRoot(ctx.root);
  if (!pointer.ok && pointer.code === "no-pointer") {
    return { output: local.output, ...(local.warnings.length > 0 && { warnings: local.warnings }) };
  }
  const warnings = [...local.warnings];
  let root: ReturnType<typeof listOneBoard> | undefined;
  if (pointer.ok) {
    root = listOneBoard(filters, pointer.root, ctx.format, []);
    warnings.push(...root.warnings.map((w) => `root board: ${w}`));
  } else {
    warnings.push(rootUnavailableText(pointer));
  }
  let output: string;
  if (ctx.format === "json") {
    const localData = (JSON.parse(local.output) as { data: Array<Record<string, unknown>> }).data;
    const rootData = root ? (JSON.parse(root.output) as { data: Array<Record<string, unknown>> }).data : [];
    output = JSON.stringify(successEnvelope([
      ...localData.map((r) => ({ ...r, board: "local" })),
      ...rootData.map((r) => ({ ...r, board: "root" })),
    ]), null, 2);
  } else {
    output = root
      ? `${local.output}\n\n## Root board (${pointer.ok ? pointer.root : ""})\n\n${root.output}`
      : local.output;
  }
  return { output, ...(warnings.length > 0 && { warnings }) };
}

/** ISS-1429: the "root rulings unavailable" line for a recorded pointer that cannot be followed. */
function rootUnavailableText(pointer: { reason: string; attempted?: string }): string {
  return `root rulings unavailable: ${pointer.reason}${pointer.attempted !== undefined ? ` (recorded root: ${pointer.attempted})` : ""}`;
}

/** The list of one board's rulings, as `ruling list` has always rendered it. */
function listOneBoard(
  filters: { scopeTag?: string; superseded?: boolean; status?: string },
  boardRoot: string,
  format: OutputFormat,
  items: ReadonlyArray<Ticket | Issue>,
): { output: string; warnings: string[] } {
  const { rulings, unavailableIds, scanCompleteness, hasUnrecoverableEntries, warnings, lifecycleById } = loadRulingsSafe(boardRoot);
  let filtered = rulings;
  if (filters.scopeTag) {
    filtered = filtered.filter((r) => r.scopeTags.includes(filters.scopeTag!));
  }
  const allWarnings = [...warnings];
  // T-567: one operation date for every ending this call derives, and one
  // citation context (built on that date) for every chain this call checks.
  const opDate = todayUtc();
  const endingById = endingMapFor(rulings, lifecycleById, opDate);
  const rulingCtx = buildCitationResolutionContext(rulings, unavailableIds, scanCompleteness, hasUnrecoverableEntries, opDate);
  const ledgerUnverifiable = scanCompleteness !== "complete" || unavailableIds.size > 0 || hasUnrecoverableEntries;
  const resolutions = new Map<string, CitationResolution>();
  const resolutionOf = (id: string): CitationResolution => {
    let res = resolutions.get(id);
    if (res === undefined) { res = resolveCitation(id, rulingCtx); resolutions.set(id, res); }
    return res;
  };
  // Ids a chain filter dropped because their chain state could not be verified.
  const unverified = new Set<string>();
  const noteUnverified = (id: string, res: CitationResolution): void => {
    if (res.status !== "resolved" && res.status !== "ended") unverified.add(id);
  };
  const shownAs = (r: Ruling) => {
    const lc = lifecycleById.get(r.id);
    return lc === undefined ? undefined : displayStateOf(lc, endingById.get(r.id) ?? null);
  };
  if (filters.status !== undefined) {
    // T-522: `accepted` means the effectively accepted set minus superseded
    // (what binds NOW); `superseded` is its own bucket; the legacy form is
    // folded into `accepted` because a 1.15 record is accepted by shape.
    if (!(RULING_LIST_FILTERS as readonly string[]).includes(filters.status)) {
      throw new CliValidationError("invalid_input", `Unknown status "${filters.status}": must be one of ${RULING_LIST_FILTERS.join(", ")}`);
    }
    filtered = filtered.filter((r) => {
      const lc = lifecycleById.get(r.id);
      const binding = lc === "accepted" || lc === "accepted-legacy";
      switch (filters.status as RulingListFilter) {
        case "all": return true;
        case "accepted": return binding;
        case "current": {
          // T-567 round 1 (F1): a lifecycle says nothing about an unreadable
          // or unverifiable successor. Current means the chain verifiably
          // ends here and the ruling has not ended.
          if (!binding) return false;
          const res = resolutionOf(r.id);
          noteUnverified(r.id, res);
          return verifiedHeadOf(res, r.id) === "live";
        }
        case "spent":
        case "expired": return shownAs(r) === filters.status;
        default: return lc === filters.status;
      }
    });
  } else {
    // T-567: with no filter, an ended ruling is hidden; `--status all` (or the ending's own name) shows it.
    filtered = filtered.filter((r) => {
      const shown = shownAs(r);
      return shown !== "spent" && shown !== "expired";
    });
  }
  if (filters.superseded !== undefined) {
    // Codex round-2 finding 1: a naive successorsByTarget lookup only sees
    // LOADED rulings' own `supersedes` pointers -- an unreadable ruling could
    // hide the true successor, silently letting a superseded ruling pass a
    // `--superseded false` filter as falsely current. Route through the same
    // fail-closed resolver every citation uses (resolveCitation): a ruling
    // only counts as current/superseded when its OWN chain state actually
    // resolves; anything indeterminate is excluded from both filtered sets
    // rather than guessed into either one.
    filtered = filtered.filter((r) => {
      const resolution = resolutionOf(r.id);
      noteUnverified(r.id, resolution);
      if (resolution.status === "resolved") return resolution.stale === filters.superseded;
      // T-567: an ended head is never current; a ruling whose chain reaches a
      // later (ended) head is still superseded.
      if (resolution.status === "ended") return filters.superseded === true && resolution.head.id !== resolution.citedId;
      return false;
    });
  }
  if (filters.superseded !== undefined || filters.status === "current") {
    if (ledgerUnverifiable) {
      allWarnings.push(
        "ruling ledger scan is incomplete or contains unreadable files; entries whose chain state cannot be verified are excluded from this superseded/current filter",
      );
    } else if (unverified.size > 0) {
      allWarnings.push(
        `the chain state of ${[...unverified].sort().join(", ")} cannot be verified (an unverifiable successor claim); excluded from this superseded/current filter`,
      );
    }
  }
  if (format === "md") {
    // T-522 plan section 6: the Markdown list IS the Decisions listing.
    const index = buildSuccessorIndex(rulings);
    const output = formatDecisionsListing(filtered, lifecycleById, { index }, items, endingById);
    return { output, warnings: allWarnings };
  }
  return { output: formatRulingList(filtered, format, lifecycleById, endingById), warnings: allWarnings };
}

/**
 * T-567 (F3): what binds now, by scope tag, newest first. One operation
 * date; the root board only through the recorded pointer.
 */
export function handleRulingCurrent(scope: string | undefined, ctx: CommandContext): CommandResult {
  const opDate = todayUtc();
  const scan = loadRulingsSafe(ctx.root);
  const local = buildCitationResolutionContext(scan.rulings, scan.unavailableIds, scan.scanCompleteness, scan.hasUnrecoverableEntries, opDate);
  const upward = loadUpwardBoard(ctx.root);
  const result = rulingCurrent(upward ? { ...local, upward } : local, opDate, scope);
  const output = ctx.format === "json" ? JSON.stringify(successEnvelope(result), null, 2) : formatRulingCurrentMd(result);
  return { output, ...(scan.warnings.length > 0 && { warnings: [...scan.warnings] }) };
}

export function handleRulingGet(id: string, ctx: CommandContext): CommandResult {
  const local = getOnBoard(id, ctx.root, ctx.format);
  if (local.errorCode !== "not_found") return local;
  // ISS-1429: a ruling that is not on this board may be on the root board this
  // node records. Read-only; no recorded pointer means exactly the old answer.
  const pointer = resolveOrchestratorRoot(ctx.root);
  if (!pointer.ok) {
    if (pointer.code === "no-pointer") return local;
    return {
      output: formatError("io_error", `Ruling ${id} is not on this board, and the ${rootUnavailableText(pointer)}`, ctx.format),
      exitCode: ExitCode.USER_ERROR,
      errorCode: "io_error",
    };
  }
  const fromRoot = getOnBoard(id, pointer.root, ctx.format);
  if (fromRoot.errorCode === "not_found") {
    return {
      output: formatError("not_found", `Ruling ${id} not found on this board or the root board (${pointer.root})`, ctx.format),
      exitCode: ExitCode.USER_ERROR,
      errorCode: "not_found",
    };
  }
  if (fromRoot.errorCode !== undefined) return fromRoot;
  return { ...fromRoot, output: servedByRoot(fromRoot.output, ctx.format, pointer.root) };
}

/** Marks a root-served `ruling get` reply: JSON `servedBy` and `servedFrom`, Markdown a `Board:` line. */
function servedByRoot(output: string, format: OutputFormat, root: string): string {
  if (format === "json") {
    const env = JSON.parse(output) as { data: Record<string, unknown> };
    return JSON.stringify({ ...env, data: { ...env.data, servedBy: "root", servedFrom: root } }, null, 2);
  }
  return `Board: root (${root})\n${output}`;
}

function getOnBoard(id: string, boardRoot: string, format: OutputFormat): CommandResult {
  const ctx = { root: boardRoot, format };
  const { rulings, unavailableIds, scanCompleteness, hasUnrecoverableEntries, warnings } = loadRulingsSafe(ctx.root);
  const ruling = rulings.find((r) => r.id === id);
  if (!ruling) {
    if (unavailableIds.has(id)) {
      return {
        output: formatError("io_error", `Ruling ${id} exists but is currently unreadable`, ctx.format),
        exitCode: ExitCode.USER_ERROR,
        errorCode: "io_error",
      };
    }
    // Codex round-3 finding 2: when the directory itself could not be
    // enumerated, we never actually looked for `id` -- claiming "not found"
    // would be a false negative under the same fail-closed read contract
    // resolveCitation already honors (a failed scan means unverifiable, not
    // absent).
    if (scanCompleteness !== "complete") {
      return {
        output: formatError("io_error", `Cannot verify whether ruling ${id} exists: the ruling ledger scan is incomplete`, ctx.format),
        exitCode: ExitCode.USER_ERROR,
        errorCode: "io_error",
        ...(warnings.length > 0 && { warnings }),
      };
    }
    return {
      output: formatError("not_found", `Ruling ${id} not found`, ctx.format),
      exitCode: ExitCode.USER_ERROR,
      errorCode: "not_found",
    };
  }
  // T-567: one operation date for the citation state and the ending.
  const opDate = todayUtc();
  const rulingCtx = buildCitationResolutionContext(rulings, unavailableIds, scanCompleteness, hasUnrecoverableEntries, opDate);
  const resolution = resolveCitation(id, rulingCtx);
  const lifecycle = rulingCtx.lifecycleById.get(id);
  const ending = endingMapFor([ruling], rulingCtx.lifecycleById, opDate).get(id) ?? null;
  const extras = {
    ...(lifecycle !== undefined && { lifecycle }),
    reasons: classifyLifecycle(ruling).reasons,
    proposalsAgainst: proposalsAgainst(rulings, id).map((p) => p.id),
    ending,
    extendedBy: extendedByFor(rulings, id),
  };
  return { output: formatRuling(ruling, ctx.format, resolution, extras), ...(warnings.length > 0 && { warnings }) };
}

/**
 * C-v4.1 commit 7: ruling get with the ledger-state line (Markdown) or
 * `data.ledgerState` (JSON). Both clients call this; a refusal passes through.
 */
function isServedByRoot(output: string, format: OutputFormat): boolean {
  if (format === "json") return (JSON.parse(output) as { data?: { servedBy?: unknown } }).data?.servedBy === "root";
  return output.startsWith("Board: root (");
}

/** The raw config of another board, for its ledger options; undefined when unreadable. */
function readBoardConfig(board: string): unknown {
  try {
    return JSON.parse(readFileSync(join(board, ".story", "config.json"), "utf-8"));
  } catch {
    return undefined;
  }
}

export async function handleRulingGetWithLedger(id: string, ctx: CommandContext): Promise<CommandResult> {
  const result = handleRulingGet(id, ctx);
  if (result.exitCode !== undefined || result.errorCode !== undefined) return result;
  // ISS-1429: a root-served ruling's ledger state is the root board's.
  const pointer = isServedByRoot(result.output, ctx.format) ? resolveOrchestratorRoot(ctx.root) : undefined;
  const board = pointer?.ok ? pointer.root : ctx.root;
  // The serving board's own default branch: the root's may differ from the node's.
  const config = board === ctx.root ? ctx.state.config : readBoardConfig(board);
  const s = await ledgerState(board, join(board, ".story", "rulings", `${id}.json`), ledgerOptions(config));
  return { ...result, output: withLedgerState(result.output, ctx.format, s) };
}

// --- Write handlers ---

/** One cited item, resolved to the record that will be rewritten. */
type CitedTarget =
  | { kind: "ticket"; item: Ticket }
  | { kind: "issue"; item: Issue };

/**
 * Resolves every `--cites` ref against loaded state and deduplicates by the
 * resolved record, NOT by the ref the caller typed.
 *
 * Deduplication is load bearing rather than tidiness. `runTransactionUnlocked`
 * derives its temp path deterministically as `${target}.${process.pid}.tmp`, so
 * two operations on one target share it: the first `rename` consumes it and the
 * second fails ENOENT AFTER the journal is marked `commitStarted`. A repeated
 * ref would therefore be a mid-commit failure, not a harmless no-op. Both
 * `--cites T-001 --cites T-001` and a display/canonical pair naming one item
 * reach that, because `resolveTicketRef` accepts either form.
 *
 * An unresolvable or ambiguous ref REFUSES the whole create, before anything is
 * written: a ruling whose citation silently did not land is worse than no
 * ruling, because the recorder would believe it is reachable.
 */
function resolveCitedTargets(state: ProjectState, cites: readonly string[]): CitedTarget[] {
  const byRecord = new Map<string, CitedTarget>();
  for (const ref of cites) {
    const trimmed = ref.trim();
    if (trimmed === "") {
      throw new CliValidationError("invalid_input", "Empty item ref in --cites");
    }
    const ticketShaped = isTicketShapedRef(trimmed);
    const issueShaped = isIssueShapedRef(trimmed);
    if (!ticketShaped && !issueShaped) {
      throw new CliValidationError(
        "invalid_input",
        `Cannot cite "${trimmed}": rulings are cited by tickets and issues only (T- or ISS- form, or a canonical t-/i- id)`,
      );
    }
    const resolved = issueShaped ? state.resolveIssueRef(trimmed) : state.resolveTicketRef(trimmed);
    if (resolved.kind === "missing") {
      throw new CliValidationError("not_found", `Cannot cite "${trimmed}": no such item`);
    }
    if (resolved.kind === "ambiguous") {
      throw new CliValidationError(
        "conflict",
        `Cannot cite "${trimmed}": ambiguous, matches ${resolved.matches.map((m) => m.id).join(", ")}`,
      );
    }
    const kind = issueShaped ? "issue" : "ticket";
    // The MAP keyed by the RESOLVED record is the dedupe. Keying by the ref the
    // caller typed would not collapse a display/canonical pair naming one item,
    // and `Map.set` on an existing key keeps its original insertion position, so
    // first-seen order survives. An explicit has()/continue guard here was
    // tried and is provably equivalent to the `set` alone, so it is not kept:
    // a line that looks like the defence while the Map is doing the work
    // invites someone to "simplify" the Map away later.
    const key = `${kind}:${resolved.item.id}`;
    byRecord.set(
      key,
      kind === "issue"
        ? { kind: "issue", item: resolved.item as Issue }
        : { kind: "ticket", item: resolved.item as Ticket },
    );
  }
  return [...byRecord.values()];
}

export interface RulingCreateInput extends NarrativeArgs, RelationInput {
  text: string;
  attribution: string;
  date: string;
  scopeTags: string[];
}

/**
 * T-567 plan 5b: what the overlap gate reads, fresh, under the caller's lock.
 * The root board comes from the recorded pointer only; no other board is read.
 */
function gateContext(root: string): { local: CitationResolutionContext; root: RootView; opDate: string } {
  const opDate = todayUtc();
  const scan = loadRulingsSafe(root);
  return {
    local: buildCitationResolutionContext(scan.rulings, scan.unavailableIds, scan.scanCompleteness, scan.hasUnrecoverableEntries, opDate),
    root: rootViewOf(loadUpwardBoard(root)),
    opDate,
  };
}

/** The ruling ids the new ruling's LOCAL items cite. A root item is never read. */
function citedBy(items: ReadonlyArray<{ readonly citesRulings?: readonly string[] }>): Set<string> {
  return new Set(items.flatMap((item) => item.citesRulings ?? []));
}

/** The relation fields a new record stores for the chosen relation. */
function relationFields(choice: RelationChoice, seen: readonly string[]): { extends?: string[]; unrelatedTo?: string[] } {
  if (choice.kind === "extends") return { extends: [...choice.ids] };
  if (choice.kind === "unrelated") return { unrelatedTo: [...seen] };
  return {};
}

/** Refuses an attribution outside RULING_ATTRIBUTIONS and returns the caller identity; runs before any lock. */
export function rulingCreatePreflight(attribution: string, clientTaskId: string | undefined): OwnerTaskLike {
  if (!RULING_ATTRIBUTIONS.includes(attribution as RulingAttribution)) {
    throw new CliValidationError(
      "invalid_input",
      `Unknown attribution "${attribution}": must be one of ${RULING_ATTRIBUTIONS.join(", ")}`,
    );
  }
  return requireCallerIdentity(clientTaskId);
}

/**
 * The accepted ruling a create records, minted and validated, not written.
 * Caller holds the lock. T-567: text, then relations and overlap, then the
 * graph, all on fresh state and all before any write. `items` is called
 * after the text check, so an answer-shape refusal comes first.
 */
function buildAcceptedRuling(
  input: RulingCreateInput,
  recordedBy: OwnerTaskLike,
  config: Config,
  root: string,
  items: () => ReadonlyArray<{ readonly citesRulings?: readonly string[] }>,
): Ruling {
  const newId = generateCanonicalId("r");
  assertRulingWritesEnabled(config, root, newId);
  checkRulingText(input);
  const choice = relationChoice(input);
  const gate = gateContext(root);
  const seen = checkRelations(choice, { tags: input.scopeTags, cited: citedBy(items()), excludeId: newId }, gate.local, gate.root, gate.opDate);
  checkGraph(choice, newId, gate.local, gate.root);
  const edge = choice.kind === "supersedes" ? choice.id : null;
  const narrative = narrativeFrom(input);
  const payload = {
    id: newId,
    text: input.text,
    attribution: input.attribution as RulingAttribution,
    recordedBy,
    date: input.date,
    scopeTags: input.scopeTags,
    supersedes: edge,
    proposesToSupersede: edge,
    ...relationFields(choice, seen.map((c) => c.id)),
    ...(narrative && { narrative }),
  };
  // T-522: `create` records an ACCEPTED ruling, so it carries the same
  // acceptance evidence `accept` would write. The recorder's claim of who
  // ruled is the record's own attribution.
  return validateOrThrow({
    ...payload,
    status: "accepted",
    acceptance: makeAcceptance(payload, { attribution: payload.attribution, recordedBy, date: input.date }),
  });
}

/**
 * T-537: a ruling create prepared and checked but NOT written, for a caller
 * that holds `.story/.lock` and commits the ruling in its own transaction (a
 * checkpoint resolved by a ruling commits both at once). Refused when the
 * ruling's file already exists, as the cited create below refuses.
 */
export async function prepareRulingUnlocked(
  input: RulingCreateInput,
  recordedBy: OwnerTaskLike,
  config: Config,
  root: string,
  items: ReadonlyArray<{ readonly citesRulings?: readonly string[] }> = [],
): Promise<{ ruling: Ruling; op: { op: "write"; target: string; content: string } }> {
  const ruling = buildAcceptedRuling(input, recordedBy, config, root, () => items);
  const prepared = await prepareRulingWrite(ruling, root);
  if (await pathExists(prepared.target)) {
    throw new CliValidationError("conflict", `Ruling ${ruling.id} already exists; refusing to overwrite it`);
  }
  return { ruling, op: { op: "write", target: prepared.target, content: prepared.content } };
}

/**
 * ISS-1436: `--cites-answer <id>:<generation>:<revision>:<digest>[:<artifactRef>]`.
 * The artifact is everything after the fourth colon, so a path may contain one.
 */
export function parseCitesAnswer(value: string): CheckpointAnswer {
  const parts = value.split(":");
  const [id, g, r, digest] = parts;
  const artifactRef = parts.length > 4 ? parts.slice(4).join(":") : undefined;
  const count = (v: string | undefined) => (v !== undefined && /^[1-9][0-9]{0,8}$/.test(v) ? Number(v) : NaN);
  if (!id || Number.isNaN(count(g)) || Number.isNaN(count(r)) || !digest || !/^[0-9a-f]{64}$/.test(digest) || artifactRef === "") {
    throw new CliValidationError("invalid_input", `--cites-answer "${value}": expected <id>:<generation>:<revision>:<digest>[:<artifactRef>] with positive counters and a 64-hex digest`);
  }
  return { id, generation: count(g), revision: count(r), digest, ...(artifactRef !== undefined ? { artifactRef } : {}) };
}

/** ISS-1436: `--answers <id>` needs all three of its state flags; any of them alone is refused. */
export function answersFromFlags(f: { answers?: string; generation?: number; revision?: number; digest?: string; artifact?: string }): CheckpointAnswer | undefined {
  const given = [f.generation, f.revision, f.digest, f.artifact].some((v) => v !== undefined);
  if (f.answers === undefined) {
    if (given) throw new CliValidationError("invalid_input", "--answers-generation, --answers-revision, --answers-digest and --answers-artifact go with --answers <checkpoint id>");
    return undefined;
  }
  if (f.generation === undefined || f.revision === undefined || f.digest === undefined) {
    throw new CliValidationError("invalid_input", "--answers needs --answers-generation, --answers-revision and --answers-digest (the state shown by checkpoint list)");
  }
  return { id: f.answers, generation: f.generation, revision: f.revision, digest: f.digest, ...(f.artifact !== undefined ? { artifactRef: f.artifact } : {}) };
}

export async function handleRulingCreate(
  args: RulingCreateInput & {
    cites?: string[];
    clientTaskId?: string;
    /** ISS-1436: the checkpoint this ruling answers, resolved in the same transaction. */
    answers?: CheckpointAnswer;
    /** ISS-1436: typed checkpoint-answer citations: each answers its checkpoint and also cites it. */
    citesAnswers?: readonly CheckpointAnswer[];
    actor?: string;
  },
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const recordedBy = rulingCreatePreflight(args.attribution, args.clientTaskId);
  const answerList: CheckpointAnswer[] = [...(args.answers ? [args.answers] : []), ...(args.citesAnswers ?? [])];
  // A typed answer citation is also an ordinary citation of its checkpoint.
  // ISS-1429: a checkpoint answered here is always this board's own item, so
  // it is cited as `.:<id>` and never meets the cross-board bare-ref rule.
  let cites = [...(args.cites ?? []), ...(args.citesAnswers ?? []).map((a) => `.:${a.id}`)];
  // ISS-1429 T1: node items are validated read-only and never written here.
  let nodeTargets: NodeCiteTarget[] = [];
  const by = answerList.length > 0 ? await resolveActor(root, args.actor) : "";

  let created: Ruling | undefined;
  // ONE LOCK. This handler already holds `.story/.lock`, which is NOT
  // re-entrant, so the citation appends happen inside it rather than through a
  // nested `withProjectLock`. Measured rather than assumed: a nested
  // acquisition does not hang forever, it spins to `project-lock.ts`'s
  // `DEFAULT_DEADLINE_MS` (5,000) and then THROWS a lock-acquisition error, so
  // every cited create would fail five seconds in. Same verdict either way,
  // different symptom, and the symptom is what a future debugger will see.
  await withProjectLock(root, { strict: true }, async (loadResult) => {
    if (cites.length > 0) {
      const split = await preflightCrossBoardCites(root, loadResult.state, cites);
      cites = split.local;
      nodeTargets = split.nodes;
    }
    let targets: CitedTarget[] = [];
    const ruling = buildAcceptedRuling(rulingInputForAnswers(loadResult.state, args, answerList), recordedBy, loadResult.state.config, root, () => {
      targets = resolveCitedTargets(loadResult.state, cites);
      return targets.map((t) => t.item);
    });

    if (cites.length === 0 && answerList.length === 0) {
      await writeRulingUnlocked(ruling, root, { createOnly: true });
      created = ruling;
      return;
    }

    // ISS-1436: the citation a checkpoint ticket gains is folded into its resolution write.
    const answeredCites = new Map<string, string[]>();

    // SET-UNION, never replacement. `resolveCitesRulingsInput`'s
    // full-replacement convention is right for an explicit `--cites-ruling`
    // update and wrong here: this path adds one citation and must leave every
    // other one standing. Items whose set does not change contribute no write.
    const itemOps: Array<{ op: "write"; target: string; content: string }> = [];
    for (const target of targets) {
      const existing = target.item.citesRulings ?? [];
      if (existing.includes(ruling.id)) continue;
      const next = [...existing, ruling.id];
      if (target.kind === "ticket" && answerList.length > 0) answeredCites.set(target.item.id, next);
      // T-481: a citesRulings rewrite is a reference, not an edit; it never stamps.
      const prepared =
        target.kind === "issue"
          ? await prepareIssueWrite({ ...target.item, citesRulings: next }, root, { touch: false })
          : await prepareTicketWrite({ ...target.item, citesRulings: next }, root, { touch: false });
      itemOps.push({ op: "write", target: prepared.target, content: prepared.content });
    }

    const answered = answerList.length > 0
      ? await prepareRulingAnswersUnlocked(loadResult.state, root, answerList, args.text, ruling.id, by, (id) => answeredCites.get(id))
      : { ticketIds: new Set<string>(), ops: [] as { op: "write"; target: string; content: string }[] };
    const answeredPaths = new Set(answered.ops.map((o) => o.target));
    const citeOps = itemOps.filter((o) => !answeredPaths.has(o.target));

    // Carries every invariant the transaction does not: schema parse, id check,
    // the serialized-byte cap the READER also applies, the `.story/rulings`
    // mkdir the first ruling in a project needs, and `guardPath`.
    const rulingPrepared = await prepareRulingWrite(ruling, root);

    // No-overwrite, and weaker than `atomicCreate` on purpose: `rename` always
    // overwrites, so the transaction cannot express create-only. Under this
    // exclusive lock the check is exact. It defends against a minted-id
    // collision and a leftover file, NOT against a concurrent writer -- the
    // lock is what does that.
    if (await pathExists(rulingPrepared.target)) {
      throw new CliValidationError(
        "conflict",
        `Ruling ${ruling.id} already exists; refusing to overwrite it`,
      );
    }

    // Items FIRST, ruling LAST. The transaction renames in order, and forward
    // recovery completes a partial commit at the next lock acquisition, so this
    // only decides which residue is visible in the window between. Items-first
    // leaves citations pointing at a ruling that does not exist yet, which
    // resolves as `missing`: a status every renderer prints as a warning and the
    // plan-pin guard refuses on. Ruling-first would leave a ruling that nothing
    // cites, which is silent and is precisely the failure this ticket exists to
    // prevent. Fail loud, not dark.
    try {
      // ISS-1436: a checkpoint this ruling answers is written LAST, after the
      // ruling, so an approval never names a ruling that is not on disk.
      recordPrimaryTarget(rulingPrepared.target);
      await runTransactionUnlocked(root, [
        ...citeOps,
        { op: "write", target: rulingPrepared.target, content: rulingPrepared.content },
        ...answered.ops,
      ]);
    } catch (err) {
      // The plan's recovery-pending outcome, reported by NAME rather than
      // collapsed into "Transaction failed".
      //
      // After the commit begins, some targets are already renamed and the
      // journal is left in place so `doRecoverTransaction` finishes the rest at
      // the next lock acquisition. The caller must not retry: a retry mints a
      // second ruling beside the one recovery is about to complete, and with
      // items-first ordering the citations already on disk point at THIS id. So
      // the id is in the message -- it is the only handle the operator has on
      // what recovery will finish.
      // ISS-1399: the marker may not have reached disk, so recovery can roll
      // this create back as well as finish it.
      if (err instanceof TransactionRecoveryPendingError && err.phase === "marker-unconfirmed") {
        throw new CliValidationError(
          "io_error",
          `Ruling ${ruling.id}: the create may or may not have been applied; the next storybloq command finishes or rolls it back. `
            + `Then run \`storybloq ruling get ${ruling.id}\` and \`storybloq validate\` before any retry: a retry after it was applied adds a second ruling. `
            + `Underlying failure: ${err.message}`,
        );
      }
      // ISS-1399: applied; only the journal removal's durability is unconfirmed.
      if (err instanceof TransactionCommittedUnconfirmedError) {
        throw new CliValidationError(
          "io_error",
          `Ruling ${ruling.id} was created, but its final durability step could not be confirmed. `
            + `Do NOT retry this create: it would add a second ruling. `
            + `Run \`storybloq ruling get ${ruling.id}\` and \`storybloq validate\` to confirm. `
            + `Underlying failure: ${err.message}`,
        );
      }
      if (err instanceof TransactionRecoveryPendingError) {
        throw new CliValidationError(
          "io_error",
          `Ruling ${ruling.id}: the commit had already begun and forward recovery is pending. `
            + `Do NOT retry this create: it would add a second ruling beside the one recovery completes. `
            + `Run \`storybloq ruling get ${ruling.id}\` and \`storybloq validate\` to see what landed, then continue from there. `
            // The underlying failure survives the translation too. Lock
            // ownership lost and an EIO on a rename call for different
            // responses, and the wrapper above carries it for exactly that
            // reason -- dropping it one layer up would undo the point.
            + `Underlying failure: ${err.message}`,
        );
      }
      throw err;
    }
    created = ruling;
  });

  if (!created) throw new Error("Ruling not created");
  const hygiene = scanProseHygiene(proseFields(args, ["text", "context", "alternatives", "consequences", "reconsiderWhen"]));
  if (nodeTargets.length === 0) return { hygiene, output: formatRulingCreateResult(created, format) };
  return { hygiene, output: formatCrossBoardCreate(created, nodeTargets, format) };
}

const CREATE_NOT_IDEMPOTENT =
  "Do not repeat this create: it is not idempotent, and a second run records a second ruling. "
  + "If this reply is lost, find the ruling with `storybloq ruling list` on this board (by its text and date), then run only the commands below.";

/** ISS-1429 T1/T2/T4: the root ruling plus, per node item, the exact command that cites it there. */
function formatCrossBoardCreate(ruling: Ruling, targets: readonly NodeCiteTarget[], format: OutputFormat): string {
  const toCite = targets.map((t) => ({ node: t.node, kind: t.kind, id: t.id, displayId: t.displayId, linked: t.linked, ...nodeCiteCommands(t, ruling.id) }));
  if (format === "json") {
    const base = JSON.parse(formatRulingCreateResult(ruling, format)) as { data: Record<string, unknown> };
    base.data.toCite = toCite;
    base.data.note = CREATE_NOT_IDEMPOTENT;
    return JSON.stringify(base, null, 2);
  }
  const lines = [formatRulingCreateResult(ruling, format), "", "Not yet cited on its node (create writes the root board only). Run each, here (MCP) or in the node checkout (CLI); running one twice is a no-op:"];
  for (const t of toCite) {
    lines.push(`- ${t.node}:${t.displayId}`, `  MCP: ${t.mcp}`, `  CLI: ${t.cli}`);
    if (!t.linked) lines.push(`  Warning: ${t.node} is not linked to this root, so its own reads will not show the ruling; run \`storybloq node link <root>\` in that node.`);
  }
  lines.push("", CREATE_NOT_IDEMPOTENT);
  return lines.join("\n");
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
}

/**
 * Section 9's corrected transaction contract:
 * - `--with <newId>`: three-way branch on `new.supersedes`'s CURRENT value
 *   (ruling #1) -- null -> one-time validated write; already === oldId ->
 *   idempotent no-op; anything else -> refuse, naming the existing chain.
 * - no `--with` (create-and-supersede): construct a brand-new ruling whose
 *   `supersedes` is `oldId` from birth, validated against the candidate
 *   graph before the one `atomicCreate`.
 *
 * Fail-closed precondition (ruling #3): refuses outright while ANY ruling
 * in the project is unreadable or the scan is incomplete -- a chain edit
 * against an unverifiable graph is never attempted.
 */
export async function handleRulingSupersede(
  oldId: string,
  args: {
    withId?: string;
    text?: string;
    attribution?: string;
    date?: string;
    scopeTags?: string[];
    clientTaskId?: string;
    branch?: boolean;
    extends?: string[];
    unrelated?: boolean;
  } & NarrativeArgs,
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  // Mirrors the CLI's own `.conflicts("with", ...)` wiring (register.ts) so
  // an MCP caller -- which has no equivalent yargs-level enforcement -- gets
  // the same refusal instead of `withId` silently winning and text/
  // attribution/date/scopeTags being discarded without a word.
  if (args.withId && (args.text !== undefined || args.attribution !== undefined || args.date !== undefined || args.scopeTags !== undefined)) {
    throw new CliValidationError(
      "invalid_input",
      "withId is mutually exclusive with text/attribution/date/scopeTags: link an existing ruling with withId, or create a new one with the other fields, never both",
    );
  }
  // T-567: a new superseding ruling's relation is supersedes; naming another
  // one too is ambiguous, refused before anything is read.
  if (args.withId === undefined) relationChoice({ supersedes: oldId, extends: args.extends, unrelated: args.unrelated });
  else if (args.extends !== undefined || args.unrelated !== undefined) {
    throw new CliValidationError("invalid_input", "extends and unrelated apply to a new superseding ruling, not to withId");
  }

  let result: { ruling: Ruling; noop: boolean } | undefined;

  await withProjectLock(root, { strict: true }, async (loadResult) => {
    const newId = generateCanonicalId("r");
    assertRulingWritesEnabled(loadResult.state.config, root, newId);
    const { rulings, unavailableIds, scanCompleteness, hasUnrecoverableEntries } = loadRulingsSafe(root);
    if (scanCompleteness !== "complete" || unavailableIds.size > 0 || hasUnrecoverableEntries) {
      throw new CliValidationError(
        "conflict",
        "Refusing to edit the supersedes chain: the ruling ledger is currently unverifiable (an unreadable ruling or incomplete scan). Fix the unreadable file(s) first.",
      );
    }
    const byId = new Map(rulings.map((r) => [r.id, r]));
    if (!byId.has(oldId)) {
      throw new CliValidationError("not_found", `Ruling ${oldId} not found`);
    }

    if (args.withId) {
      const existing = byId.get(args.withId);
      if (!existing) {
        throw new CliValidationError("not_found", `Ruling ${args.withId} not found`);
      }
      if (existing.supersedes === oldId) {
        result = { ruling: existing, noop: true };
        return;
      }
      if (existing.supersedes !== null) {
        throw new CliValidationError(
          "conflict",
          `ruling_successor_already_linked: Ruling ${args.withId} already supersedes ${existing.supersedes}; refusing to repoint an existing chain link`,
        );
      }
      // T-522: a proposal never gets an edge through this path; `accept` is
      // the one write that records an edge WITH evidence.
      if (existing.status === "proposed") {
        throw new CliValidationError(
          "invalid_input",
          `Ruling ${existing.id} is a proposal; accept it with \`ruling accept ${existing.id} --revision ${payloadDigest(existing)}\` instead of linking it`,
        );
      }
      const refusal = validateSupersedeCandidate(rulings, existing.id, oldId, { branch: args.branch });
      if (refusal) {
        throw new CliValidationError("invalid_input", `Cannot link ${existing.id} to supersede ${oldId}: ${refusal.detail}`);
      }
      // A legacy record is linked in place, as in 1.15. A 1.16 accepted
      // record's edge is INSIDE its accepted payload (the digest covers
      // `proposesToSupersede`), so linking it re-records the acceptance for
      // the new payload: same claimed attribution as the record itself, the
      // caller as recorder. This is the same footing as create-and-supersede,
      // which also mints acceptance on the caller's word.
      const linked = { ...existing, supersedes: oldId, ...(existing.status !== undefined && { proposesToSupersede: oldId }) };
      const updated = validateOrThrow(
        existing.status === undefined
          ? linked
          : {
              ...linked,
              status: "accepted",
              acceptance: makeAcceptance(linked, {
                attribution: existing.attribution,
                recordedBy: requireCallerIdentity(args.clientTaskId),
                date: existing.acceptance?.date ?? existing.date,
              }),
            },
      );
      await writeRulingUnlocked(updated, root);
      result = { ruling: updated, noop: false };
      return;
    }

    if (!args.text || !args.attribution || !args.date) {
      throw new CliValidationError(
        "invalid_input",
        "Specify either --with <existing-ruling-id>, or --text/--attribution/--date to create a new superseding ruling",
      );
    }
    if (!RULING_ATTRIBUTIONS.includes(args.attribution as RulingAttribution)) {
      throw new CliValidationError(
        "invalid_input",
        `Unknown attribution "${args.attribution}": must be one of ${RULING_ATTRIBUTIONS.join(", ")}`,
      );
    }
    const recordedBy = requireCallerIdentity(args.clientTaskId);
    // T-567: the answer-shape gate runs first on the new ruling's text.
    checkRulingText({ text: args.text, context: args.context, alternatives: args.alternatives, asQuestion: args.asQuestion });
    // T-567: the overlap gate covers a superseding create too. The relation
    // is supersedes, so only the scans can refuse here: an unreadable
    // configured root refuses exactly as `ruling create --supersedes` does.
    const gate = gateContext(root);
    checkRelations(relationChoice({ supersedes: oldId }), { tags: args.scopeTags ?? [], cited: new Set(), excludeId: newId }, gate.local, gate.root, gate.opDate);
    const refusal = validateSupersedeCandidate(rulings, newId, oldId, { branch: args.branch });
    if (refusal) {
      throw new CliValidationError("invalid_input", `Cannot supersede ${oldId}: ${refusal.detail}`);
    }
    const narrative = narrativeFrom(args);
    const payload = {
      id: newId,
      text: args.text,
      attribution: args.attribution as RulingAttribution,
      recordedBy,
      date: args.date,
      scopeTags: args.scopeTags ?? [],
      supersedes: oldId,
      proposesToSupersede: oldId,
      ...(narrative && { narrative }),
    };
    const candidate = validateOrThrow({
      ...payload,
      status: "accepted",
      acceptance: makeAcceptance(payload, { attribution: payload.attribution, recordedBy, date: args.date }),
    });
    await writeRulingUnlocked(candidate, root, { createOnly: true });
    result = { ruling: candidate, noop: false };
  });

  if (!result) throw new Error("Ruling supersede did not complete");
  return { hygiene: scanProseHygiene(proseFields(args, ["text", "context", "alternatives", "consequences", "reconsiderWhen"])), output: formatRulingSupersedeResult(result.ruling, result.noop, format) };
}


// --- T-522: proposal lifecycle write handlers ---

/**
 * `ruling propose`: one file, no item writes. A proposal names the ruling it
 * asks to replace in `proposesToSupersede` and the items it is for in
 * `proposedFor`; its own `supersedes` stays null so a 1.15 reader's index,
 * which reads `supersedes` unconditionally, cannot be displaced by it.
 */
export async function handleRulingPropose(
  args: {
    text: string;
    attribution: string;
    date: string;
    scopeTags: string[];
    proposesToSupersede?: string;
    proposedFor?: string[];
    clientTaskId?: string;
    extends?: string[];
    unrelated?: boolean;
  } & NarrativeArgs,
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  if (!RULING_ATTRIBUTIONS.includes(args.attribution as RulingAttribution)) {
    throw new CliValidationError(
      "invalid_input",
      `Unknown attribution "${args.attribution}": must be one of ${RULING_ATTRIBUTIONS.join(", ")}`,
    );
  }
  const recordedBy = requireCallerIdentity(args.clientTaskId);
  let created: Ruling | undefined;
  await withProjectLock(root, { strict: true }, async (loadResult) => {
    const newId = generateCanonicalId("r");
    assertRulingWritesEnabled(loadResult.state.config, root, newId);
    // T-567: text, then relations and overlap, then the target checks.
    checkRulingText(args);
    const target = args.proposesToSupersede ?? null;
    const choice = relationChoice({ supersedes: target, extends: args.extends, unrelated: args.unrelated });
    const { rulings, unavailableIds, scanCompleteness, hasUnrecoverableEntries } = loadRulingsSafe(root);
    // Trimmed before dedupe and persist: resolveCitedTargets trims when it
    // resolves, and `accept` re-resolves what was PERSISTED.
    const proposedFor = [...new Set((args.proposedFor ?? []).map((ref) => ref.trim()).filter((ref) => ref.length > 0))];
    const items = proposedFor.length > 0 ? resolveCitedTargets(loadResult.state, proposedFor).map((t) => t.item) : [];
    const gate = gateContext(root);
    const seen = checkRelations(choice, { tags: args.scopeTags, cited: citedBy(items), excludeId: newId }, gate.local, gate.root, gate.opDate);
    if (choice.kind === "extends") checkGraph(choice, newId, gate.local, gate.root);
    if (target !== null && !rulings.some((r) => r.id === target) && gate.root.kind === "board" && gate.root.ctx.rulingsById.has(target)) {
      throw new CliValidationError("invalid_input", `ruling_supersedes_invalid: ${target} lives on the root board; supersedes is local-only`);
    }
    if (target !== null) {
      if (scanCompleteness !== "complete" || unavailableIds.size > 0 || hasUnrecoverableEntries) {
        throw new CliValidationError(
          "conflict",
          "Refusing to propose against a ruling: the ruling ledger is currently unverifiable (an unreadable ruling or incomplete scan). Fix the unreadable file(s) first.",
        );
      }
      const existing = rulings.find((r) => r.id === target);
      if (!existing) throw new CliValidationError("not_found", `Ruling ${target} not found`);
      const lc = lifecycleOf(existing, buildSuccessorIndex(rulings));
      if (!isEffectivelyAccepted(lc)) {
        throw new CliValidationError(
          "invalid_input",
          `Cannot propose against ${target}: it is ${lc}, not an accepted ruling${lc === "proposed" ? "; withdraw or accept it first" : ""}`,
        );
      }
    }
    const narrative = narrativeFrom(args);
    const ruling = validateOrThrow({
      id: newId,
      text: args.text,
      attribution: args.attribution as RulingAttribution,
      recordedBy,
      date: args.date,
      scopeTags: args.scopeTags,
      supersedes: null,
      status: "proposed",
      proposesToSupersede: target,
      proposedFor,
      ...relationFields(choice, seen.map((c) => c.id)),
      reviewedCandidates: seen.map((c) => c.id),
      ...(narrative && { narrative }),
    });
    await writeRulingUnlocked(ruling, root, { createOnly: true });
    created = ruling;
  });
  if (!created) throw new Error("Ruling not proposed");
  return { hygiene: scanProseHygiene(proseFields(args, ["text", "context", "alternatives", "consequences", "reconsiderWhen"])), output: formatRulingProposeResult(created, format) };
}

/**
 * `ruling accept <id> --revision <digest>`: one lock. `validateAcceptCandidate`
 * gates the write; then the proposed-for items gain the citation (set union)
 * and the ruling is rewritten as accepted with the edge copied into
 * `supersedes`, items FIRST and ruling LAST through the same transaction
 * `create --cites` uses, for the same fail-loud reason.
 *
 * Repeat after completion is a noop success ONLY on valid local acceptance
 * state: explicit status accepted, no conflict, no classification violation,
 * and the current digest equals both the recorded acceptance digest and the
 * revision the caller quoted. It performs no writes. Anything else is refused
 * with the classification reason.
 */
export async function handleRulingAccept(
  id: string,
  args: {
    revision: string;
    attribution: string;
    date: string;
    branch?: boolean;
    clientTaskId?: string;
  },
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  if (!RULING_ATTRIBUTIONS.includes(args.attribution as RulingAttribution)) {
    throw new CliValidationError(
      "invalid_input",
      `Unknown attribution "${args.attribution}": must be one of ${RULING_ATTRIBUTIONS.join(", ")}`,
    );
  }
  if (!/^[0-9a-f]{64}$/.test(args.revision)) {
    throw new CliValidationError("invalid_input", "--revision must be the 64-hex revision shown by `ruling get`");
  }
  const recordedBy = requireCallerIdentity(args.clientTaskId);
  let result: { ruling: Ruling; noop: boolean } | undefined;

  await withProjectLock(root, { strict: true }, async (loadResult) => {
    assertRulingWritesEnabled(loadResult.state.config, root, id);
    const loaded = loadRulingsSafe(root);
    const { rulings, unavailableIds, scanCompleteness, hasUnrecoverableEntries } = loaded;
    const existing = rulings.find((r) => r.id === id);
    if (!existing) {
      if (unavailableIds.has(id) || scanCompleteness !== "complete") {
        throw new CliValidationError("io_error", `Ruling ${id} cannot be read or the ledger scan is incomplete`);
      }
      throw new CliValidationError("not_found", `Ruling ${id} not found`);
    }
    const ctx = buildCitationResolutionContext(rulings, unavailableIds, scanCompleteness, hasUnrecoverableEntries);
    const lifecycle = ctx.lifecycleById.get(id)!;

    // The noop rule, checked before anything else so a retry after a
    // completed accept is safe and writes nothing.
    if (
      existing.status === "accepted"
      && existing.acceptance !== undefined
      && classifyLifecycle(existing).reasons.length === 0
      && lifecycle !== "conflicted"
      && payloadDigest(existing) === existing.acceptance.payloadDigest
      && args.revision === existing.acceptance.payloadDigest
    ) {
      result = { ruling: existing, noop: true };
      return;
    }

    const state = loadResult.state;
    const itemExists = (ref: string): boolean =>
      state.resolveTicketRef(ref).kind === "found" || state.resolveIssueRef(ref).kind === "found";
    const refusal = validateAcceptCandidate(existing, args.revision, ctx, itemExists, { branch: args.branch });
    if (refusal) {
      throw new CliValidationError(
        refusal.code === "revision_mismatch" ? "conflict" : "invalid_input",
        `Cannot accept ${id}: ${refusal.detail}`,
      );
    }
    // T-567 (H1): an ending leaves the target's lifecycle accepted, so the
    // check above passes a target that was completed or expired after the
    // proposal was written. Accepting would revive a decision that no longer
    // binds. The explicit `ruling supersede` of an ended ruling stays open.
    if (existing.proposesToSupersede) {
      const target = rulings.find((r) => r.id === existing.proposesToSupersede);
      const ended = target ? endingOf(target, ctx.opDate ?? todayUtc()) : null;
      if (ended) {
        throw new CliValidationError(
          "invalid_input",
          `Cannot accept ${id}: the ruling it supersedes, ${existing.proposesToSupersede}, has ended (${ended.kind}); withdraw ${id}, or supersede ${existing.proposesToSupersede} explicitly with \`ruling supersede\``,
        );
      }
    }
    // T-567 plan 5d: the relation is read back from the record, never asked
    // for again, and no text check runs. Extends targets must still be
    // accepted; a gated proposal must see no new overlap.
    const choice = storedRelation(existing);
    const upward = rootViewOf(loadUpwardBoard(root));
    // supersedes was checked above, with --branch; only extends is left.
    if (choice.kind === "extends") checkGraph(choice, id, ctx, upward);
    if (existing.reviewedCandidates !== undefined) {
      checkRootScan(choice, upward);
      const items = resolveCitedTargets(state, existing.proposedFor ?? []).map((t) => t.item);
      const known = new Set([
        ...existing.reviewedCandidates,
        ...(existing.proposesToSupersede ? [existing.proposesToSupersede] : []),
        ...(existing.extends ?? []),
        ...(existing.unrelatedTo ?? []),
      ]);
      const fresh = overlapCandidates({ tags: existing.scopeTags, cited: citedBy(items), excludeId: id }, ctx, upward, ctx.opDate ?? todayUtc())
        .filter((c) => !known.has(c.id))
        .map((c) => c.id);
      if (fresh.length > 0) {
        throw new CliValidationError(
          "conflict",
          `ruling_overlap_changed: ${fresh.join(", ")} now overlap${fresh.length === 1 ? "s" : ""} ${id}; withdraw ${id} and propose again, choosing supersedes, extends or unrelated for ${fresh.join(", ")}`,
        );
      }
    }

    const accepted = validateOrThrow({
      ...existing,
      status: "accepted",
      supersedes: existing.proposesToSupersede ?? null,
      acceptance: makeAcceptance(existing, { attribution: args.attribution as RulingAttribution, recordedBy, date: args.date }),
    });

    const targets = resolveCitedTargets(state, existing.proposedFor ?? []);
    const itemOps: Array<{ op: "write"; target: string; content: string }> = [];
    for (const target of targets) {
      const current = target.item.citesRulings ?? [];
      if (current.includes(accepted.id)) continue;
      const next = [...current, accepted.id];
      // T-481: a citesRulings rewrite is a reference, not an edit; it never stamps.
      const prepared =
        target.kind === "issue"
          ? await prepareIssueWrite({ ...target.item, citesRulings: next }, root, { touch: false })
          : await prepareTicketWrite({ ...target.item, citesRulings: next }, root, { touch: false });
      itemOps.push({ op: "write", target: prepared.target, content: prepared.content });
    }
    const rulingPrepared = await prepareRulingWrite(accepted, root);
    try {
      recordPrimaryTarget(rulingPrepared.target);
      await runTransactionUnlocked(root, [
        ...itemOps,
        { op: "write", target: rulingPrepared.target, content: rulingPrepared.content },
      ]);
    } catch (err) {
      // ISS-1399: the marker may not have reached disk, so recovery can roll
      // this accept back as well as finish it.
      if (err instanceof TransactionRecoveryPendingError && err.phase === "marker-unconfirmed") {
        throw new CliValidationError(
          "io_error",
          `Ruling ${accepted.id}: the accept may or may not have been applied; the next storybloq command finishes or rolls it back. `
            + `Then run \`storybloq ruling get ${accepted.id}\` and \`storybloq validate\` before any retry. `
            + `Underlying failure: ${err.message}`,
        );
      }
      // ISS-1399: applied; only the journal removal's durability is unconfirmed.
      if (err instanceof TransactionCommittedUnconfirmedError) {
        throw new CliValidationError(
          "io_error",
          `Ruling ${accepted.id} was accepted, but its final durability step could not be confirmed. `
            + `Do NOT re-run with different arguments; run \`storybloq ruling get ${accepted.id}\` and \`storybloq validate\` to confirm. `
            + `A repeat \`ruling accept ${accepted.id} --revision ${args.revision}\` is a safe no-op. `
            + `Underlying failure: ${err.message}`,
        );
      }
      if (err instanceof TransactionRecoveryPendingError) {
        throw new CliValidationError(
          "io_error",
          `Ruling ${accepted.id}: the accept had already begun and forward recovery is pending. `
            + `Do NOT re-run with different arguments; run \`storybloq ruling get ${accepted.id}\` and \`storybloq validate\` to see what landed. `
            + `A repeat \`ruling accept ${accepted.id} --revision ${args.revision}\` after recovery is a safe no-op. `
            + `Underlying failure: ${err.message}`,
        );
      }
      throw err;
    }
    result = { ruling: accepted, noop: false };
  });

  if (!result) throw new Error("Ruling accept did not complete");
  return { output: formatRulingAcceptResult(result.ruling, result.noop, format) };
}

/** `ruling withdraw <id> [--reason]`: proposed records only. */
export async function handleRulingWithdraw(
  id: string,
  args: { reason?: string; clientTaskId?: string },
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const recordedBy = requireCallerIdentity(args.clientTaskId);
  let withdrawn: Ruling | undefined;
  await withProjectLock(root, { strict: true }, async (loadResult) => {
    assertRulingWritesEnabled(loadResult.state.config, root, id);
    const { rulings, unavailableIds, scanCompleteness, lifecycleById } = loadRulingsSafe(root);
    const existing = rulings.find((r) => r.id === id);
    if (!existing) {
      if (unavailableIds.has(id) || scanCompleteness !== "complete") {
        throw new CliValidationError("io_error", `Ruling ${id} cannot be read or the ledger scan is incomplete`);
      }
      throw new CliValidationError("not_found", `Ruling ${id} not found`);
    }
    const lc = lifecycleById.get(id);
    if (lc !== "proposed") {
      throw new CliValidationError("invalid_input", `Cannot withdraw ${id}: it is ${lc}, not a proposal. Withdrawal never revokes an accepted ruling; supersede it instead.`);
    }
    withdrawn = validateOrThrow({
      ...existing,
      status: "withdrawn",
      withdrawal: { recordedBy, createdAt: new Date().toISOString(), ...(args.reason && { reason: args.reason }) },
    });
    await writeRulingUnlocked(withdrawn, root);
  });
  if (!withdrawn) throw new Error("Ruling withdraw did not complete");
  return { output: formatRulingWithdrawResult(withdrawn, format) };
}

/**
 * T-567 section 6: `ruling complete` (kind spent) and `ruling expire` (kind
 * expired) append recorded evidence that an accepted ruling has ended. The
 * ending is outside the payload digest, so the acceptance stays valid and the
 * lifecycle stays accepted; only the CLI/MCP display state changes.
 *
 * mayAppendEnding refuses, each with no write:
 * - ruling_already_superseded: an authoritative successor exists (the
 *   successor is what binds; an ending recorded first survives a LATER
 *   supersede, G5, but is never appended after one);
 * - ruling_not_endable: the record is not effectively accepted (proposed,
 *   withdrawn, quarantined, conflicted);
 * - ruling_already_ended: `ending` is already present, naming its kind and date.
 * Refusal names travel in the message under the public `conflict` /
 * `invalid_input` codes; ErrorCode stays a closed set.
 */
export async function handleRulingEnding(
  kind: RulingEndingKind,
  id: string,
  args: { reason: string; date?: string; clientTaskId?: string },
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const verb = kind === "spent" ? "complete" : "expire";
  if (typeof args.reason !== "string" || args.reason.trim().length === 0) {
    throw new CliValidationError("invalid_input", `ruling ${verb} needs --reason: say what ended it`);
  }
  const recordedBy = requireCallerIdentity(args.clientTaskId);
  const opDate = todayUtc();
  const date = args.date ?? opDate;
  if (args.date !== undefined && kind === "spent") {
    throw new CliValidationError("invalid_input", "ruling complete records today's date; --date is for ruling expire only");
  }
  if (!DateSchema.safeParse(date).success) {
    throw new CliValidationError("invalid_input", `--date must be a calendar date (YYYY-MM-DD), got ${JSON.stringify(date)}`);
  }
  if (date > opDate) {
    throw new CliValidationError("invalid_input", `Ending date ${date} is in the future; an ending records what has happened. Set expiresOn for a planned expiry.`);
  }
  let ended: Ruling | undefined;
  await withProjectLock(root, { strict: true }, async (loadResult) => {
    assertRulingWritesEnabled(loadResult.state.config, root, id);
    const { rulings, unavailableIds, scanCompleteness, hasUnrecoverableEntries, lifecycleById } = loadRulingsSafe(root);
    const existing = rulings.find((r) => r.id === id);
    if (!existing) {
      if (unavailableIds.has(id) || scanCompleteness !== "complete") {
        throw new CliValidationError("io_error", `Ruling ${id} cannot be read or the ledger scan is incomplete`);
      }
      throw new CliValidationError("not_found", `Ruling ${id} not found`);
    }
    // A successor hiding in an unreadable file would make this ending a
    // write on a record that no longer binds: refuse rather than guess.
    if (scanCompleteness !== "complete" || unavailableIds.size > 0 || hasUnrecoverableEntries) {
      throw new CliValidationError("conflict", `Refusing to end ${id}: the ruling ledger is currently unverifiable (an unreadable ruling or incomplete scan), so a successor cannot be ruled out. Fix the unreadable file(s) first.`);
    }
    const lc = lifecycleById.get(id)!;
    if (lc === "superseded") {
      throw new CliValidationError("conflict", `ruling_already_superseded: ${id} has a successor; the successor is what binds, so there is nothing to end.`);
    }
    if (!isEffectivelyAccepted(lc)) {
      throw new CliValidationError("invalid_input", `ruling_not_endable: ${id} is ${lc}; only an accepted ruling can end.${lc === "proposed" ? " Withdraw a proposal instead." : ""}`);
    }
    if (existing.ending) {
      throw new CliValidationError("conflict", `ruling_already_ended: ${id} already ended (${existing.ending.kind} on ${existing.ending.date}).`);
    }
    // T-567 round 1 (F8): a complete scan does not prove there is no
    // successor. A loaded record whose claim to supersede this one cannot be
    // verified (quarantined, conflicted) leaves this lifecycle accepted while
    // the chain is uncertain. Only a verified head may end; an expiresOn-only
    // head (derived, not yet recorded) may record its ending.
    const res = resolveCitation(id, buildCitationResolutionContext(rulings, unavailableIds, scanCompleteness, hasUnrecoverableEntries, opDate));
    if (verifiedHeadOf(res, id) === null) {
      throw new CliValidationError(
        "conflict",
        `Refusing to end ${id}: it has an unverifiable successor claim (${res.status === "indeterminate" ? res.reason : res.status}${"ids" in res && res.ids?.length ? `: ${res.ids.join(", ")}` : ""}), so whether it still binds cannot be verified. Resolve the claim first.`,
      );
    }
    const candidate = validateOrThrow({
      ...existing,
      ending: { kind, reason: args.reason, date, recordedBy, createdAt: new Date().toISOString() },
    });
    const problems = endingEvidenceProblems(candidate);
    if (problems.length > 0) throw new CliValidationError("invalid_input", `Cannot end ${id}: ${problems.join("; ")}`);
    await writeRulingUnlocked(candidate, root);
    ended = candidate;
  });
  if (!ended) throw new Error(`Ruling ${verb} did not complete`);
  return { output: formatRulingEndingResult(ended, format) };
}

/** `ruling complete <id> --reason`: the ruling did its job (kind spent). */
export function handleRulingComplete(id: string, args: { reason: string; clientTaskId?: string }, format: OutputFormat, root: string): Promise<CommandResult> {
  return handleRulingEnding("spent", id, args, format, root);
}

/** `ruling expire <id> --reason [--date]`: the ruling's time ran out (kind expired). */
export function handleRulingExpire(id: string, args: { reason: string; date?: string; clientTaskId?: string }, format: OutputFormat, root: string): Promise<CommandResult> {
  return handleRulingEnding("expired", id, args, format, root);
}
