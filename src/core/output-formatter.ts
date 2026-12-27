import { computeIssueFlow, formatIssueFlow, ISSUE_FLOW_SEMANTICS } from "./issue-flow.js";
import { localDateOf } from "./local-date.js";
import { excludedCounts, excludedLine } from "./record-diagnostics.js";
import { ExitCode } from "./exit-codes.js";
export { ExitCode, type ExitCodeValue } from "./exit-codes.js";
import type { ArrangementCompactResult, ArrangementRebindResult, ArrangementRotateResult, DuetRoute, DuetView } from "./duet-coordination.js";
import { arrangementCapacity, type ArrangementCapacity } from "./arrangement-compaction.js";
import { assignmentIdOf, isCompactedAssignment } from "../models/duet.js";
import { displayIdOf } from "./resolver.js";
import { ENABLE_GIT_REFS_REMEDY } from "./branch-allocation-warning.js";
import { effectivePriority, effectiveWaitingOn, type OutputFormat, type ErrorCode } from "../models/types.js";
import type { FederationState, FederationNodeEntry } from "../federation/state.js";
import type { Config } from "../models/config.js";
import type { Ticket } from "../models/ticket.js";
import type { Issue } from "../models/issue.js";
import { dispositionEvidenceView, issueJsonBody, issueStatusLabel, effectiveResolutionKind, isEffectivelyWithdrawn, ticketEffectiveJson, ticketJsonBody, ticketResolutionKindView, type TicketEffectiveJson } from "./resolution-kind.js";
import type { Note } from "../models/note.js";
import type { Lesson } from "../models/lesson.js";
import type { Roadmap } from "../models/roadmap.js";
import type { DependencyReleaseReason, ProjectState } from "./project-state.js";
import type { CrossNodeRefStatus } from "../federation/cross-node-resolver.js";
import type { LoadWarning } from "./errors.js";
import type { ValidationResult, ValidationFinding, ValidationLevel } from "./validation.js";
import type { LedgerIntegrityResult } from "./ledger-integrity.js";
import type { NextTicketOutcome, NextTicketsOutcome, WaitingInventory, WaitingItem } from "./queries.js";
import type { RecommendResult } from "./recommend.js";
import { isHandoverWindowIncomplete } from "./recommend.js";
import type { HandoverBriefResult, HandoverBriefEntry } from "./handover-brief.js";
import type { CreateLineageResult, LineageWarning, LinesRow, LinesView } from "./handover-lineage.js";
import type { ContinueResult } from "./handover-line-memo.js";
import type { HandoverLinesAddition, OtherLines } from "./handover-selection.js";
import type { SectionRecord, TrajectoryEntry } from "./markdown-sections.js";
import type { ReconcileResult } from "./reconcile.js";
import type { DoctorResult } from "./team-doctor.js";
import type { ActiveSessionSummary, SessionScanDiagnostic } from "./session-scan.js";
import type { StatusRoster } from "./roster-view.js";
import type { Arrangement, ArrangementLifecycle, ArrangementRole } from "../models/arrangement.js";
import type { GateAck } from "../models/gate-ack.js";
import type { LandingsResult } from "./landings.js";
import type { Earmark } from "../models/types.js";
import type { StorybloqClient } from "../autonomous/client-profile.js";
import { sanitizeDisplayText, sanitizeDisplayPath, MAX_PROSE_LENGTH } from "./display-text.js";
import { boundedLines } from "./bounded-list.js";
import { checkpointCounts, checkpointSummary, type CheckpointCounts, type CheckpointSummary } from "./checkpoint-display.js";
import type { CitationResolution } from "./ruling.js";
import { renderCitation, rulingAttributionCaveat } from "./ruling.js";
import type { Ruling } from "../models/ruling.js";
import { displayStateOf, payloadDigest, type EndingView, type LifecycleReason, type RulingLifecycle } from "./ruling-lifecycle.js";

/**
 * How many diagnostic lines the human-readable section may carry (ISS-897).
 *
 * Enough that a real incident -- a handful of unreadable directories -- is
 * reported in full, and few enough that a directory built to flood cannot take
 * the response. The JSON payload is unaffected and still carries every entry.
 */
const MAX_DIAGNOSTIC_LINES = 20;

/**
 * How many session rows either status formatter renders (ISS-897).
 *
 * One pen per repo is the invariant this output exists to protect, so a real
 * project has a handful of sessions; a hundred is a signal in itself, and the
 * count says so without the rows.
 */
const MAX_SESSION_ROWS = 25;
import type { SelftestResult } from "../cli/commands/selftest.js";
import type { BusSummary } from "../bus/schemas.js";
import { describeDeliveryTiers } from "../bus/schemas.js";

type BusStatusInput =
  | BusSummary
  | { readonly enabled: true; readonly error: { readonly code: string; readonly message: string } }
  | undefined;

// Bus line(s) for the Markdown status views. D7: stays quiet until the Bus is
// enabled. T-428 adds the runtime_lost line and, for a disabled-but-evidenced
// checkout, surfaces the config-revert diagnostic (carried in nextActions) instead
// of staying silent, so a reverted `features.bus` is visible outside JSON.
function busStatusLines(bus: BusStatusInput): string[] {
  if (!bus) return [];
  if ("error" in bus) {
    return [`Bus: unavailable [${bus.error.code}] ${escapeMarkdownInline(bus.error.message)}`];
  }
  if (bus.setupState === "disabled") {
    const revert = bus.nextActions.find((action) => action.includes("config.features.bus"));
    return revert ? [`Bus: ${revert}`] : [];
  }
  if (bus.setupState === "ready") {
    // T-427: honest per-tier wording; never the raw `deliveryMode` enum (which can
    // read "live delivery" and oversell a notify-on-boundary channel as push).
    return [`Bus: ready; ${bus.endpoints} connected; delivery: ${describeDeliveryTiers(bus.deliveryCapabilities)}`];
  }
  if (bus.setupState === "waiting_for_peer") {
    return ["Bus: waiting for peer; run `storybloq bus setup` in the other task"];
  }
  if (bus.setupState === "runtime_lost") {
    // Neutral wording: runtime_lost covers both an absent runtime and one whose
    // instance no longer matches this checkout's evidence. BusSummary does not carry
    // the loss reason, so avoid asserting "deleted" for the mismatch case.
    return ["Bus: runtime lost; `.story/bus/` is absent or no longer matches this checkout's deletion-evidence; run `storybloq bus setup` to re-establish it"];
  }
  if (bus.setupState === "invalid") {
    // A present-but-broken runtime: corrupt layout or unreadable deletion-evidence.
    // Never fall through to the "not set up" line, which would misdescribe it.
    return ["Bus: invalid; the runtime or its deletion-evidence is corrupt; run `storybloq bus doctor`"];
  }
  return bus.initialized
    ? [`Bus: ${bus.setupState}`]
    : ["Bus: enabled, not set up in this checkout; run `storybloq bus setup`"];
}
import { phasesWithStatus, isBlockerCleared } from "./queries.js";

function resolveTicketRefDisplay(ref: string, state: ProjectState): string {
  const result = state.resolveTicketRef(ref);
  if (result.kind === "found") {
    return displayIdOf(result.item);
  }
  return ref;
}

function resolveLessonRefDisplay(ref: string, state: ProjectState): string {
  const result = state.resolveLessonRef(ref);
  if (result.kind === "found") {
    return displayIdOf(result.item);
  }
  return ref;
}

/** SKILL PROTOCOL: SKILL.md Step 2b matches this literal string. Do not change without updating SKILL.md. */
export const EMPTY_SCAFFOLD_HEADING = "## Getting Started";

// --- Exit Codes ---

// --- JSON Envelopes ---

export interface SuccessEnvelope<T> {
  readonly version: 1;
  readonly data: T;
}

export interface ErrorEnvelope {
  readonly version: 1;
  readonly error: { readonly code: ErrorCode; readonly message: string };
}

export interface PartialEnvelope<T> {
  readonly version: 1;
  readonly data: T;
  readonly warnings: readonly { type: string; file: string; message: string }[];
  readonly partial: true;
}

export function successEnvelope<T>(data: T): SuccessEnvelope<T> {
  return { version: 1, data };
}

export function errorEnvelope(
  code: ErrorCode,
  message: string,
): ErrorEnvelope {
  return { version: 1, error: { code, message } };
}

/**
 * The "no .story/ project" failure, rendered in whichever JSON family the
 * calling command documents (ISS-910).
 *
 * These guards sit in the yargs adapter, ahead of the shared run.ts pipeline,
 * so they never passed through a formatter and answered in prose even under
 * --format json. That hands an automated caller non-JSON on stdout for the
 * most routine failure there is -- the same parser breakage this issue exists
 * to close, one layer above the handlers.
 *
 * `family` is the command's documented JSON shape: "envelope" for the shared
 * {version, error} contract, "ok" for the {"ok", ...} commands. The Markdown
 * rendering is byte-identical to what these guards emitted before.
 *
 * It lives HERE, beside errorEnvelope, rather than in cli/helpers.ts: helpers
 * is in the type-fixture program for ISS-886 (via cli/array-options.ts), and
 * giving it an edge to this module widens that fixture's tsc program to the
 * whole repo, surfacing unrelated pre-existing errors as fixture failures.
 */
export function noProjectFoundOutput(format: unknown, family: "envelope" | "ok"): string {
  const message = "No .story/ project found.";
  if (format !== "json") return message;
  return family === "ok"
    ? JSON.stringify({ ok: false, error: message }, null, 2)
    : JSON.stringify(errorEnvelope("not_found", message), null, 2);
}

export function partialEnvelope<T>(
  data: T,
  warnings: readonly LoadWarning[],
): PartialEnvelope<T> {
  return {
    version: 1,
    data,
    warnings: warnings.map((w) => ({
      type: w.type,
      file: w.file,
      message: w.message,
    })),
    partial: true,
  };
}

// --- Markdown Safety ---

/**
 * Escapes only heading and list markers at the start of a line (unordered and
 * ordered) so an embedded field cannot start a new Markdown block inside the
 * formatter's own `md` output.
 *
 * This is NOT a Markdown or HTML sanitizer. Inline-structural, HTML-entity, and
 * backslash escaping were intentionally removed: the only consumers of formatter
 * output are plain-text sinks (CLI stdout and MCP `text` results to the model),
 * neither of which decodes entities or renders Markdown, so that escaping never
 * got decoded and instead leaked as visible noise like `&amp;`, `\(`, `\[`.
 * Blockquotes (`>`) and inline characters are passed through for plain-text
 * readability. Do not reintroduce inline/HTML escaping unless a real
 * Markdown/HTML renderer is added downstream.
 */
export function escapeMarkdownInline(text: string): string {
  return text
    .replace(/(^|\n)([#\-+*])/g, "$1\\$2")
    .replace(/(^|\n)(\d+)\./g, "$1$2\\.");
}

/**
 * Full Markdown + HTML escaping for content embedded in a rendered, shareable
 * document (the `storybloq export` output). Unlike escapeMarkdownInline (which
 * only guards line-start markers for plain-text sinks), this also neutralizes
 * inline structure, HTML, and link injection, because the export document is
 * meant to be opened in a Markdown viewer where an unescaped title could inject
 * a link or raw HTML.
 */
export function escapeMarkdownDocument(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/([`*_~\[\]()|])/g, "\\$1")
    .replace(/(^|\n)([#\-+*])/g, "$1\\$2")
    .replace(/(^|\n)(\d+)\./g, "$1$2\\.");
}

/**
 * Break the syntax a Markdown renderer AUTOLINKS, without hiding the text.
 *
 * `escapeMarkdownDocument` kills the explicit `[text](url)` form by escaping
 * the brackets and parentheses, which is the dangerous shape -- a link whose
 * visible text and destination disagree. It leaves a BARE
 * `https://elsewhere.example` alone, and GitHub-flavoured Markdown turns that
 * into a clickable link on its own, so a payload that simply omits the wrapper
 * gets a live link out of an escaper that appears to have neutralized it.
 *
 * `&#58;`, `&#46;` and `&#64;` render as `:`, `.` and `@`, so the address stays
 * readable and a reader can still see exactly what was claimed. What it cannot
 * do is form the contiguous `://` or `www.` an autolinker scans for.
 *
 * The `@` rule is unconditional, and the narrower `word@word` form it replaced
 * was wrong for the same reason bracket-escaping alone was wrong about links:
 * it neutralized the shape being thought about and left the shorter one live.
 * An email address is not the only thing an `@` produces -- `@admin` is a
 * MENTION on the surfaces that render this, so it notifies, links, and lends
 * a session-controlled string the appearance of naming a person.
 *
 * Deliberately NOT folded into `escapeMarkdownDocument`. That function is what
 * `storybloq export` uses, where a URL in a ticket description is content the
 * author put there and a working link is the point. The distinction is the
 * sink, not the syntax.
 */
export function neutralizeAutolinks(text: string): string {
  return text
    .replace(/:\/\//g, "&#58;//")
    .replace(/\bwww\./gi, "www&#46;")
    .replace(/@/g, "&#64;");
}

/**
 * The full document treatment: escape structure, then break autolinks.
 *
 * For a value that is ALREADY sanitized -- a `sanitizeDisplayText` label or a
 * `sanitizeDisplayPath` address -- since those two are not interchangeable and
 * the caller is the only one who knows which it holds. Sanitizing here would
 * either re-cap an address to a label width or leave a label unbounded.
 */
export function escapeMarkdownDocumentStrict(text: string): string {
  return neutralizeAutolinks(escapeMarkdownDocument(text));
}

/**
 * Wraps multi-line content in a fenced code block.
 * Uses a fence length longer than any backtick sequence in the content.
 */
export function fencedBlock(content: string, lang?: string): string {
  let maxTicks = 2;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxTicks) maxTicks = m.length;
    }
  }
  const fence = "`".repeat(maxTicks + 1);
  return `${fence}${lang ?? ""}\n${content}\n${fence}`;
}

/**
 * ISS-1192: inverts `fencedBlock`. When the ENTIRE input, after trimming only
 * outer whitespace, is one fenced block whose opening and closing fences are
 * equal runs of 4+ backticks with no info string, returns the inner text
 * (byte-identical to what was fenced). Otherwise returns the input unchanged.
 *
 * Never strips a 3-backtick fence (that is ordinary user content -- 3 is
 * `fencedBlock`'s own minimum for content with no backticks at all, so a
 * lower threshold here would eat legitimate user-authored fences). Never
 * strips when the fence does not span the whole input, or when it carries an
 * info string. The closing fence is matched only at the true end of input --
 * greedy backtracking naturally finds the LAST `\n<fence>` in the string, so
 * a same-length backtick run inside the content is never mistaken for the
 * close.
 */
export function stripRenderFence(input: string): { text: string; stripped: boolean } {
  const trimmed = input.trim();
  const match = /^(`{4,})\n([\s\S]*)\n\1$/.exec(trimmed);
  if (!match) return { text: input, stripped: false };
  return { text: match[2] as string, stripped: true };
}

/**
 * T-476: markdown rendering for a citing item's resolved rulings.
 * `resolutions` defaults to empty everywhere it is threaded through, so an
 * existing caller that never resolves citations renders byte-identically to
 * before this ticket -- this returns "" for an empty list.
 */
/**
 * Shared "## Cited Rulings" markdown block, also reused verbatim by the
 * autonomous-mode instruction builders (T-476 acceptance 4) -- an agent
 * reading PLAN/issue-fix instructions gets the same rendering, including the
 * unconditional anti-laundering caveat, as a human reading `ticket get`.
 */
export function formatCitedRulingsSection(resolutions: readonly CitationResolution[]): string {
  return formatCitedRulingsSectionBounded(resolutions, Number.POSITIVE_INFINITY).text;
}

/** What a bounded render produced, and what it had to leave out. */
export interface BoundedCitedRulings {
  readonly text: string;
  /** Rulings whose TEXT was replaced by a marker. Metadata is never dropped. */
  readonly truncatedIds: readonly string[];
}

/**
 * T-494: the ONE renderer, with an optional bound on ruling TEXT.
 *
 * Two tiers, because they fail differently. Id, status, stale label,
 * attribution, recorder and date are ALWAYS present and never truncated: that
 * is what makes a ruling's existence undeniable even when its text will not
 * fit. Only TEXT is subject to the budget, and a dropped text is replaced by a
 * marker naming how to fetch it, never by a silent slice.
 *
 * The bound is on text and NOT on the rendered block on purpose. Slicing the
 * rendered block would cut mid-ruling and delete every id, caveat and status
 * after the cut, which is precisely the guarantee this exists to provide.
 *
 * Inclusion is all-or-nothing per ruling and in CITATION ORDER: a ruling's text
 * goes in only if the running total still fits after adding it. Best-fit
 * packing would reorder rulings by length, and citation order is the order the
 * recorder chose.
 */
export function formatCitedRulingsSectionBounded(
  resolutions: readonly CitationResolution[],
  textBudget: number,
): BoundedCitedRulings {
  if (resolutions.length === 0) return { text: "", truncatedIds: [] };
  const truncatedIds: string[] = [];
  let spent = 0;
  const lines = resolutions.map((resolution) => {
    const rendered = renderCitation(resolution);
    if (rendered.status === "resolved" && rendered.current) {
      const staleNote = rendered.stale ? ` (superseded by ${rendered.current.id})` : "";
      const body = escapeMarkdownInline(rendered.current.text);
      // Measured on the ESCAPED text, which is what actually lands in the
      // block: escaping expands, so budgeting the raw text would under-count.
      const fits = spent + body.length <= textBudget;
      if (fits) spent += body.length;
      else truncatedIds.push(rendered.current.id);
      const head = fits
        ? `- **${escapeMarkdownInline(rendered.citedId)}**${staleNote}: "${body}"`
        : `- **${escapeMarkdownInline(rendered.citedId)}**${staleNote}: [text truncated, read with ruling_get ${rendered.current.id}]`;
      return [
        head,
        `  ${rendered.current.attribution}, recorded by ${rendered.current.recordedBy.client}/${rendered.current.recordedBy.id} on ${rendered.current.date}`,
        `  > ${rendered.current.caveat}`,
      ].join("\n");
    }
    return `- **${escapeMarkdownInline(rendered.citedId)}**: ${rendered.warning ?? rendered.status}`;
  });
  return { text: `\n\n## Cited Rulings\n\n${lines.join("\n")}`, truncatedIds };
}

/** T-476: JSON-safe embedding for a citing item's resolved rulings. */
function citedRulingsForJson(resolutions: readonly CitationResolution[]): unknown[] {
  return resolutions.map(renderCitation);
}

/**
 * One session line's worth of state-derived strings, made safe to PRINT (ISS-897).
 *
 * Every field here is read straight out of `state.json`, and several are free
 * strings by design -- `state` is deliberately unconstrained (T-328) so a newer
 * workflow state does not brick an older reader, and `mode`, `ticketId`, and
 * `ticketTitle` are equally open. `escapeMarkdownInline` protects line-leading Markdown markers -- it does not touch control characters, and it deliberately leaves inline links, HTML, code spans and emphasis alone;
 * it does not touch control characters, so an ESC or a newline in any of them
 * forges a line in the section an operator reads to decide whether another agent
 * is running. Sanitize FIRST, then escape. JSON output keeps the decoded values
 * unmodified,
 * because a consumer diffing against the file needs what is actually there.
 */
/**
 * Every session-row field, rendered inert for a Markdown DOCUMENT (ISS-897).
 *
 * `escapeMarkdownInline` was the wrong pass here and the suite pinned it as
 * intended. It guards line-leading markers and deliberately preserves inline
 * structure, which is right for a plain-text sink; the non-JSON branch of both
 * status formatters is not one. It emits `#` headings and `**bold**`, clients
 * render it, and every field below is read back out of a `state.json` -- so a
 * `ticketTitle` could author a live link, a raw element or a code span in the
 * status output an operator reads during an incident.
 *
 * The inconsistency is what settled it: `sessionDiagnosticLines` in this same
 * file already escapes strictly, and its values come from the SAME files. One
 * document cannot neutralize a directory name and leave the ticket title beside
 * it live.
 *
 * Sanitize FIRST, escape SECOND, as everywhere else: the strict pass doubles
 * backslashes, so running it before the encoder would double the ones the
 * encoder is about to write and hand back a live marker.
 *
 * Scope: session fields only. The ledger-sourced values on the same document
 * (project name, phase names, summaries) still take the inline pass, and that
 * boundary is ISS-915's -- a different source, a different set of callers, and
 * not something to change under cover of this one.
 */
function safeSessionFields(s: {
  sessionId: string;
  state: string;
  mode: string;
  ticketId: string | null;
  ticketTitle: string | null;
}): { ticket: string; state: string; mode: string; shortId: string } {
  const id = sanitizeDisplayText(s.ticketId ?? "");
  const title = escapeMarkdownDocumentStrict(sanitizeDisplayText(s.ticketTitle ?? ""));
  return {
    ticket: s.ticketId ? `${escapeMarkdownDocumentStrict(id)}: ${title}` : "",
    state: escapeMarkdownDocumentStrict(sanitizeDisplayText(s.state)),
    mode: escapeMarkdownDocumentStrict(sanitizeDisplayText(s.mode)),
    // By CODE POINT, not by UTF-16 unit. `sanitizeDisplayText` is careful not
    // to split a surrogate pair and this `slice` immediately could: an id whose
    // eighth unit lands inside an astral character leaves a lone high
    // surrogate, which draws as the replacement glyph -- so two different
    // sessions can produce the same short id, on the resumable rows an operator
    // reads to tell them apart during an incident.
    shortId: escapeMarkdownDocumentStrict([...sanitizeDisplayText(s.sessionId)].slice(0, 8).join("")),
  };
}

function formatConfigHints(state: ProjectState): string[] {
  const overrides = state.config.recipeOverrides as Record<string, unknown> | undefined;
  const backends = overrides?.reviewBackends as string[] | undefined;
  const lines: string[] = [];
  if (backends && backends.length > 0) {
    lines.push(`Review backends: ${backends.join(", ")}`);
  } else {
    lines.push("Review backends: codex, agent (default). Change with `/story settings` or `storybloq config set-overrides --json '{\"reviewBackends\": [\"codex\", \"agent\"]}'`");
  }
  lines.push("");
  return lines;
}

// --- Format Functions ---

/**
 * Markdown for the faults a session scan could not account for (ISS-897).
 *
 * Rendered only when non-empty, so an empty diagnostics collection adds no
 * Session Scan Warnings section at all. (Not a claim that the whole output is
 * unchanged from before this work: session rows now take document escaping and
 * are bounded, and a non-expired resumable lease is worded differently.) `omission` entries come first and
 * are labelled as such, because those are the ones where a session may be
 * running and was not seen -- the rest are annotations on records the scan
 * ADMITTED, which appear in the reported populations unless deduplication later
 * drops them.
 */
function sessionDiagnosticLines(diagnostics: readonly SessionScanDiagnostic[]): string[] {
  if (diagnostics.length === 0) return [];
  const concealing = diagnostics.filter((d) => d.category === "omission");
  const header = ["", "## Session Scan Warnings", ""];
  const lines: string[] = [];
  if (concealing.length > 0) {
    header.push(
      `The scan reported ${concealing.length} gap${concealing.length === 1 ? "" : "s"} under \`.story/sessions\`, ` +
        "so whether a session is running here cannot be established from this output alone." +
        (concealing.some((d) => d.sourceDir === null)
          ? " At least one is a fault against the collection itself, where nothing was enumerated and no entry was ever observed, so it names a path rather than a directory."
          : ""),
      "",
    );
  }
  for (const d of [...concealing, ...diagnostics.filter((d) => d.category !== "omission")]) {
    // Both the name and the reason carry filesystem input, and BOTH get the
    // document treatment rather than the line-start-only one the rest of this
    // formatter uses.
    //
    // The rest of this formatter is the way it is by an explicit decision:
    // inline and HTML escaping were removed because they leaked visible
    // `&amp;` and `\[` noise onto plain-text consumers. That decision is now
    // wrong for a `format: "md"` MCP result, which a client may render -- but
    // re-deciding it for every ticket title in the ledger is ISS-915, not this
    // change. What this change may not do is ADD a surface with the problem.
    // These lines are new here, they carry a directory name straight off disk,
    // and they are the incident warning itself: a name that authors a link in
    // the sentence telling an operator a session may be concealed is the worst
    // place in the output to put one. Partial protection beats none; the
    // inconsistency is recorded in ISS-915 rather than used as a reason to
    // leave the new surface open.
    //
    // BOTH renderings when there is a directory name, because they answer
    // different questions and neither substitutes for the other. The name is a
    // LABEL: short, readable, capped at a label width, and the thing a reader
    // scans a list by. It is also LOSSY -- `sanitizeDisplayText` maps every
    // control character, bidi mark and invisible to `?`, and `?` is itself a
    // legal filename character -- so `dir<ESC>x`, `dir<U+202E>x` and a directory
    // genuinely named `dir?x` all print as `dir?x`. On the one line in this
    // output that says a session may be CONCEALED, that is the failure the line
    // exists to report, manufactured by the line reporting it.
    //
    // So the reversible `sourcePath` comes too, as the ADDRESS. It is bounded by
    // `PATH_MAX` rather than a label width (truncating an address does not
    // shorten it, it makes it wrong) and it is injective, so the three names
    // above stay three names. Collection-level faults have `sourceDir: null` by
    // design and have only the address, which is why that branch prints it
    // alone rather than printing an empty label beside it.
    //
    // Sanitize FIRST, neutralize Markdown SECOND, in both branches -- but for
    // different reasons, and only one of them is a hazard. For the `sourcePath`
    // ADDRESS the order is load-bearing: `sanitizeDisplayPath` introduces and
    // doubles backslashes, and `escapeMarkdownDocumentStrict` doubles them as
    // its first step, so running the escaper last is what leaves those escapes
    // as literal text. Reversed, the encoder would double the backslash the
    // Markdown pass had just inserted and `\[` would become `\\[` -- an
    // escaped backslash followed by a live `[`. For the `sourceDir` LABEL the
    // same order is a convention: `sanitizeDisplayText` substitutes `?` and
    // touches no backslash, so it cannot suffer that. Keep it anyway, so one
    // order covers every prose sink and a call site is checkable at a glance.
    const address = escapeMarkdownDocumentStrict(sanitizeDisplayPath(d.sourcePath));
    const where =
      d.sourceDir !== null
        ? `**${escapeMarkdownDocumentStrict(sanitizeDisplayText(d.sourceDir))}** (path: ${address})`
        : `**${address}**`;
    lines.push(
      `- ${where} (${d.kind}, ${d.category}) -- ` +
        // A PROSE budget, not the label width the name above takes. The label
        // cap truncated these paragraphs mid-remedy, and the remedy is the
        // part that says not to delete anything.
        `${escapeMarkdownDocumentStrict(sanitizeDisplayText(d.reason, MAX_PROSE_LENGTH))}`,
    );
  }
  // Bounded as a SECTION, not only per entry. Each reason is capped and each
  // name is capped; the NUMBER of diagnostics is neither, and a
  // workspace-controlled sessions directory decides it -- so an md status
  // response can still be flooded with every per-value bound in place. What
  // survives the cut is the count and where the complete set is, because a
  // shortened section that does not say so reads as a complete one.
  return [
    ...header,
    ...boundedLines(lines, {
      maxLines: MAX_DIAGNOSTIC_LINES,
      noun: "scan warnings",
      fullSetHint: "The complete set is in `sessionDiagnostics` of the JSON output.",
    }),
  ];
}

/**
 * Markdown for records the scan observed but could place in neither
 * `activeSessions` nor `resumableSessions` because their lease is
 * determinately expired (ISS-943).
 *
 * Membership proves only that the LEASE is expired, never that the owning
 * process is dead -- worded accordingly, and rendered through
 * `safeSessionFields` exactly as the other two session populations are,
 * since this shares the identical `ActiveSessionSummary` shape and the
 * identical hostile-field exposure.
 */
function expiredLeaseSessionsSection(expiredLeaseSessions: readonly ActiveSessionSummary[]): string[] {
  if (expiredLeaseSessions.length === 0) return [];
  const lines = ["", "## Expired-Lease Sessions", ""];
  const rows = expiredLeaseSessions.map((s) => {
    const f = safeSessionFields(s);
    const ticket = f.ticket || `session ${f.shortId}`;
    return `- ${ticket} -- ${f.state} (${f.mode} mode), lease determinately expired; process liveness not established`;
  });
  lines.push(
    ...boundedLines(rows, {
      maxLines: MAX_SESSION_ROWS,
      noun: "expired-lease sessions",
      fullSetHint: "The complete set is in `expiredLeaseSessions` of the JSON output.",
    }),
  );
  return lines;
}

/**
 * Markdown for active duet-mode arrangements (T-473). Rendered only when
 * non-empty. `arrangementWarnings` is advisory text composed elsewhere
 * (`arrangement-loader.ts`'s `loadArrangementsSafe`, `handleStatus`'s bounds
 * staleness check) and already passed through `sanitizeDisplayText` at that
 * composition point (control/bidi characters neutralized); this function
 * additionally runs every string through `escapeMarkdownInline` before
 * rendering, same as every other piece of prose in this file, since
 * sanitizing control characters and neutralizing Markdown structure are two
 * separate concerns.
 */
/**
 * ISS-1427 C2: while a pair is active, status and recap name the watch view.
 * `since` is a value `parseActivityWindow` accepts verbatim (a duration or an
 * instant with an offset), so the printed command runs as shown.
 */
export const WATCH_CUE_DEFAULT_SINCE = "1d";
export function watchCue(since: string): string {
  return `Paired session active: storybloq watch --since ${since} shows records, landings, silent seats and owner-owed.`;
}
export function hasActivePair(arrangements: readonly { readonly lifecycle: ArrangementLifecycle }[]): boolean {
  return arrangements.some((a) => a.lifecycle === "active");
}

function arrangementsSection(arrangements: StatusArrangements): string[] {
  if (arrangements.items.length === 0 && arrangements.warnings.length === 0) return [];
  const lines = ["", "## Arrangements", ""];
  if (hasActivePair(arrangements.items)) lines.push(watchCue(WATCH_CUE_DEFAULT_SINCE), "");
  for (const a of arrangements.items) {
    const parties = a.parties.map((p) => `${p.role} (${p.client})`).join(", ");
    lines.push(
      `- ${escapeMarkdownInline(a.id)} [${a.lifecycle}] -- bounds: ${escapeMarkdownInline(a.bounds.join(", "))}; parties: ${escapeMarkdownInline(parties)}${a.route ? `; communication: ${escapeMarkdownInline(a.route.status)}${a.route.mode ? ` (${escapeMarkdownInline(a.route.mode)})` : ""}` : ""}${a.updatedAt ? `; last write ${escapeMarkdownInline(localDateOf(new Date(a.updatedAt)))}` : ""}`,
    );
  }
  for (const w of arrangements.warnings) {
    lines.push(`- warning: ${escapeMarkdownInline(w)}`);
  }
  return lines;
}

/** Active-only projection of an Arrangement for status display (T-473). */
export interface StatusArrangementSummary {
  readonly route?: DuetRoute;
  /** ISS-1448: when the record was last written; "active" is not liveness. */
  readonly updatedAt?: string;
  readonly id: string;
  readonly lifecycle: ArrangementLifecycle;
  readonly bounds: readonly string[];
  readonly parties: readonly { readonly role: ArrangementRole; readonly client: StorybloqClient }[];
}

export interface StatusArrangements {
  readonly items: readonly StatusArrangementSummary[];
  readonly warnings: readonly string[];
}

/**
 * T-432: the 30-day issue-flow window, computed once over the records the
 * project load already parsed.
 *
 * `new Date()` lives HERE and nowhere deeper: `computeIssueFlow` takes `now` as
 * a parameter so its behaviour at a window boundary is testable, and a function
 * that reads the clock internally is not.
 *
 * RETURNS NULL WHEN THE RECORDS ARE NOT THERE, and the caller then prints the
 * plain open count with no window at all. Several callers here pass a partial
 * state carrying only the counts, and the previous line survived that because
 * `activeIssueCount` is a number while this reads the array. The fix is not a
 * defensive default: printing `+0 opened / -0 resolved` over records we never
 * saw is a fabricated zero, which is the one thing this whole ticket exists to
 * prevent. No records, no window.
 */
function statusIssueFlow(state: ProjectState): ReturnType<typeof computeIssueFlow> | null {
  if (!Array.isArray(state.activeIssues)) return null;
  return computeIssueFlow(state.activeIssues, 30, new Date());
}

/**
 * T-486 U2-3: "N/M complete", splitting off withdrawn work only when there is
 * some, so a board with none reads exactly as before. A caller holding only
 * the counts (ISS-1112) may pass a state without the split: read as none.
 */
function ticketCompletion(state: ProjectState): string {
  const base = `${state.completeLeafTicketCount}/${state.leafTicketCount} complete`;
  const withdrawn = state.withdrawnLeafTicketCount ?? 0;
  return withdrawn > 0 ? `${base} (${state.deliveredLeafTicketCount} delivered, ${withdrawn} withdrawn)` : base;
}

/** The md line: the window when we have the records, the plain count when not. */
function issueLine(state: ProjectState): string {
  const flow = statusIssueFlow(state);
  const base = flow === null ? `Issues: ${state.activeIssueCount} open` : formatIssueFlow(flow);
  return `${base}${nonActionableSuffix(state)}`;
}

/**
 * ISS-1113: one clause naming how many of those open issues nobody is going to
 * act on, and why they are still counted as open.
 *
 * Printed only when there ARE some. A permanent "0 non-actionable" would be
 * noise on every project that never files one, and the number it would be
 * reporting is already implied by the open count it sits beside.
 *
 * Guarded on the field being a number because several callers here pass a
 * partial state carrying only counts (the same reason `statusIssueFlow`
 * returns null rather than fabricating a window), and a fabricated zero here
 * would claim the ledger was read when it was not.
 */
function nonActionableSuffix(state: ProjectState): string {
  const actionable = state.actionableOpenIssueCount;
  if (typeof actionable !== "number" || typeof state.activeIssueCount !== "number") return "";
  const nonActionable = state.activeIssueCount - actionable;
  if (nonActionable <= 0) return "";
  return ` (${nonActionable} non-actionable, not ranked as work)`;
}

/**
 * T-320 commit 3: the eight session fields Step 2's reconciliation reads
 * (SKILL.md 1b's fingerprint plus `mode`/`leaseExpiresAt`). Drops
 * `ticketId`/`ticketTitle`, which reconciliation never reads. Exported so the
 * acceptance test (`scripts/priming-cost.ts`'s `reconcileFingerprints`, the
 * harness's own transcription of that reconciliation logic) can run against
 * this SAME reduction rather than a second, test-local one.
 */
export function reduceSessionForCompact(s: ActiveSessionSummary): Pick<ActiveSessionSummary, "sessionId" | "sourceDir" | "state" | "mode" | "ownerTask" | "leaseState" | "leaseExpiresAt" | "compactPending"> {
  return {
    sessionId: s.sessionId,
    sourceDir: s.sourceDir,
    state: s.state,
    mode: s.mode,
    ownerTask: s.ownerTask,
    leaseState: s.leaseState,
    leaseExpiresAt: s.leaseExpiresAt,
    compactPending: s.compactPending,
  };
}

/**
 * T-320 commit 3: reduces `bus` to the six fields the ticket's amendment
 * names, dropping `participants`, `wake`, `hookDelivery`, and
 * `deliveryCapabilities` (named explicitly) plus `initialized`, `setupState`,
 * `endpoints`, `openThreads`, `parkedThreads`, `undeliverable`, and
 * `quarantined` (also outside the kept list). The error variant (bus runtime
 * unreachable) carries none of those fields to begin with, so it passes
 * through unchanged.
 */
function reduceBusForCompact(bus: BusStatusInput): unknown {
  if (!bus) return bus;
  if ("error" in bus) return bus;
  return {
    enabled: bus.enabled,
    daemonState: bus.daemonState,
    deliveryMode: bus.deliveryMode,
    pendingMessages: bus.pendingMessages,
    unacknowledgedCritical: bus.unacknowledgedCritical,
    nextActions: bus.nextActions,
  };
}

/**
 * T-320 commit 3: the compact JSON payload. Only the single-project status
 * shape is defined by the ticket (no federated/compact combination is
 * specified), so `compact` has no effect on `formatFederatedStatus`. JSON
 * only, by the ticket's own text -- callers reach this branch regardless of
 * the `format` argument, since no Markdown compact rendering exists to keep
 * byte-compatible.
 *
 * T-508: exported so the ledger sidebar Mod's projection can be checked
 * against it rather than forked. A hooks module cannot import this file (the
 * client admits only relative imports inside the plugin's own folder, and
 * this module's graph reaches `node:` code), so the sidebar carries its own
 * pure projection and one vitest asserts the two agree on a fixture `.story/`.
 * That test is what "do not fork the projection" means here; this export
 * exists to give it the other side of the equality.
 */
export function buildCompactStatusData(
  state: ProjectState,
  activeSessions: readonly ActiveSessionSummary[],
  resumableSessions: readonly ActiveSessionSummary[],
  bus: BusStatusInput,
  sessionDiagnostics: readonly SessionScanDiagnostic[] | undefined,
  expiredLeaseSessions: readonly ActiveSessionSummary[],
  arrangements: StatusArrangements,
) {
  const phases = phasesWithStatus(state);
  return {
    project: state.config.project,
    totalTickets: state.leafTicketCount,
    completeTickets: state.completeLeafTicketCount,
    openTickets: state.leafTicketCount - state.completeLeafTicketCount,
    blockedTickets: state.blockedCount,
    openIssues: state.activeIssueCount,
    // ISS-1113: `actionableOpenIssues` is deliberately NOT here, only in the
    // full payload below. T-320 pinned this key list as an exact contract --
    // `status-roster.test.ts` asserts `Object.keys(...)` equals it verbatim --
    // and widening another ticket's reduced shape is not this slice's to do.
    // Nothing reads the number programmatically; the markdown line carries it
    // for a reader either way.
    //
    // No `semantics` here (unlike full status): the compact schema explicitly
    // omits `issueFlow.semantics`.
    issueFlow: statusIssueFlow(state),
    activeNotes: state.activeNoteCount,
    activeLessons: state.activeLessonCount,
    handovers: state.handoverFilenames.length,
    isEmptyScaffold: state.isEmptyScaffold,
    setupInProgress: state.setupInProgress,
    phases: phases.map((p) => ({
      id: p.phase.id,
      name: p.phase.name,
      status: p.status,
      leafCount: p.leafCount,
    })),
    activeSessions: activeSessions.map(reduceSessionForCompact),
    resumableSessions: resumableSessions.map(reduceSessionForCompact),
    expiredLeaseSessions: expiredLeaseSessions.map(reduceSessionForCompact),
    ...(sessionDiagnostics ? { sessionDiagnostics } : {}),
    ...(bus ? { bus: reduceBusForCompact(bus) } : {}),
    arrangements: arrangements.items,
    arrangementWarnings: arrangements.warnings,
    // ISS-1430: present only when ticket or issue files were excluded.
    ...(excludedCounts(state) ? { excluded: excludedCounts(state) } : {}),
    // ISS-1509 B2: conditional, so an advise board with nothing recorded keeps
    // T-320's key list exactly; the /story skill loads this compact payload.
    ...duplicateStatusFields(state),
  };
}

/** ISS-1430: one line per kind with excluded files, bounded; none on a clean board. */
function excludedStatusLines(state: ProjectState): string[] {
  const out: string[] = [];
  const tickets = state.excludedTickets ?? [];
  const issues = state.excludedIssues ?? [];
  if (tickets.length > 0) out.push(excludedLine("ticket", tickets));
  if (issues.length > 0) out.push(excludedLine("issue", issues));
  return out;
}

/** T-507: one line, live and stale only; terminal seats are hidden from status (they stay in `roster list --all`). */
function rosterStatusLines(roster: StatusRoster | undefined): string[] {
  if (!roster) return [];
  // An unreadable roster is not an empty one, and a cut scan is not the
  // population: the line says so instead of presenting the counts as whole.
  if (roster.diagnostics.some((d) => d.startsWith("roster unreadable"))) {
    return ["Seats: unknown (roster unreadable; see roster list)"];
  }
  const partial = roster.scanTruncated || roster.resultTruncated || roster.busScanTruncated || roster.diagnostics.length > 0;
  const qualifier = partial ? " (partial; see roster list)" : "";
  return [`Seats: ${roster.live} live, ${roster.stale} stale${qualifier}`];
}

export function formatStatus(
  state: ProjectState,
  format: OutputFormat,
  activeSessions: readonly ActiveSessionSummary[] = [],
  resumableSessions: readonly ActiveSessionSummary[] = [],
  bus?: BusSummary | { readonly enabled: true; readonly error: { readonly code: string; readonly message: string } },
  // T-534: the usage-limit auto-resume is retired and status no longer
  // reports limit stops. The positional slot stays (ignored) so callers
  // passing the later arguments by position are not shifted.
  _retiredLimitStops: readonly unknown[] = [],
  sessionDiagnostics?: readonly SessionScanDiagnostic[],
  // ISS-943, APPENDED LAST and deliberately not inserted beside
  // `activeSessions`/`resumableSessions`: `formatStatus` is positional and
  // exported from the package root (`core/index.ts` -> `src/index.ts`), so
  // inserting a parameter anywhere but the end would shift `bus`/the retired slot/
  // `sessionDiagnostics` for any external caller still using positional args.
  expiredLeaseSessions: readonly ActiveSessionSummary[] = [],
  // T-473, same APPENDED-LAST discipline as `expiredLeaseSessions` above.
  // Always present, empty-when-none (same ISS-891 convention as
  // `activeSessions`) -- `arrangementWarnings` is advisory prose text and is
  // NEVER folded into `sessionDiagnostics`/any integrity-warning channel:
  // doing so would change this command's exit classification for a merely
  // degraded, non-blocking arrangement read.
  arrangements: StatusArrangements = { items: [], warnings: [] },
  // T-320 commit 3, same APPENDED-LAST discipline. JSON only: when true, this
  // returns the compact payload regardless of `format`, since the ticket
  // defines no Markdown compact rendering. Omitting it (or passing `false`)
  // leaves every prior positional caller byte-identical.
  compact: boolean = false,
  // T-507, same APPENDED-LAST discipline. The seat roster (running seats plus
  // counts), non-compact JSON and one Markdown line only: the compact payload
  // is T-320's pinned schema and does not gain a key. Omitted means unknown,
  // not empty, so a bare formatter call carries no `roster` key at all.
  roster?: StatusRoster,
): string {
  if (compact) {
    return JSON.stringify(
      successEnvelope(
        buildCompactStatusData(
          state,
          activeSessions,
          resumableSessions,
          bus,
          sessionDiagnostics,
          expiredLeaseSessions,
          arrangements,
        ),
      ),
      null,
      2,
    );
  }
  const phases = phasesWithStatus(state);
  // ISS-1112: formatStatus is exported from the package root, and a caller
  // holding only the counts passes a partial state with no phaseTickets. That
  // count is unknown, not zero: the key and the line are omitted.
  // T-486 U2-3a: a count, so it reads the counted leaves; openUnphasedLeaves stays the listing.
  const unphasedOpenTickets = typeof state.countedPhaseTickets === "function"
    ? state.countedPhaseTickets(null).filter((t) => t.status !== "complete").length
    : undefined;
  const data = {
    project: state.config.project,
    totalTickets: state.leafTicketCount,
    completeTickets: state.completeLeafTicketCount,
    // T-486 U2-3: completeTickets stays terminal; these split it.
    deliveredTickets: state.deliveredLeafTicketCount,
    withdrawnTickets: state.withdrawnLeafTicketCount,
    openTickets: state.leafTicketCount - state.completeLeafTicketCount,
    blockedTickets: state.blockedCount,
    openIssues: state.activeIssueCount,
    // ISS-1113: the subset that is work. ADDED beside `openIssues`, never
    // folded into it -- see the field's own comment on ProjectState.
    actionableOpenIssues: state.actionableOpenIssueCount,
    // T-432: the same numbers the md line prints, so the two cannot disagree.
    // `semantics` travels WITH them because "opened / resolved" is a balance of
    // record dates, not a backlog delta, and a consumer reading only the numbers
    // would have no way to know that.
    issueFlow: (() => {
      const flow = statusIssueFlow(state);
      // NULL, not a zeroed object: a consumer must be able to tell "no
      // issues opened in 30 days" from "the window could not be computed".
      return flow === null ? null : { ...flow, semantics: ISSUE_FLOW_SEMANTICS };
    })(),
    activeNotes: state.activeNoteCount,
    archivedNotes: state.archivedNoteCount,
    activeLessons: state.activeLessonCount,
    deprecatedLessons: state.deprecatedLessonCount,
    handovers: state.handoverFilenames.length,
    isEmptyScaffold: state.isEmptyScaffold,
    setupInProgress: state.setupInProgress,
    phases: phases.map((p) => ({
      id: p.phase.id,
      name: p.phase.name,
      status: p.status,
      leafCount: p.leafCount,
    })),
    // ISS-891: always present, empty when there are none. Omitting them made
    // "no sessions" and "server too old to report sessions" the same observation,
    // so every consumer -- the skill's active-session guard most of all -- had to
    // fail closed and re-verify through the CLI. Presence is now the capability
    // signal and the contents are the answer.
    activeSessions,
    resumableSessions,
    // ISS-943: same always-present, empty-when-none contract as the two
    // populations above -- a record whose lease is determinately expired but
    // whose process may still be alive, held in neither of those two.
    expiredLeaseSessions,
    // ISS-897: everything the scan could NOT account for.
    //
    // Serialized ONLY when the caller actually supplied it, which is why this
    // parameter has no default. An empty array is a positive claim -- "the scan
    // ran and concealed nothing" -- and defaulting to one would make every
    // caller that performed NO scan assert a verified-clean result, which is
    // exactly the fail-open the field exists to close. `handleStatus` always
    // passes the scanner's own output, so real status responses always carry it;
    // a bare formatter call omits it, and an absent key means "unknown", not
    // "clean".
    ...(sessionDiagnostics ? { sessionDiagnostics } : {}),
    // `bus` stays conditional, and is NOT the same defect: it is an optional
    // parameter of these exported formatters, not an answer withheld when
    // empty. The CLI always supplies a summary -- busSummary returns one with
    // `enabled: false` for a disabled project rather than undefined -- so its
    // absence here means only that a caller omitted the argument.
    ...(bus ? { bus } : {}),
    // T-473: active-only arrangements, same always-present/empty-when-none
    // convention. `arrangementWarnings` is a separate, purely advisory key --
    // never merged into `sessionDiagnostics` or any other channel this
    // command's exit code reads from.
    arrangements: arrangements.items,
    arrangementWarnings: arrangements.warnings,
    // ISS-1430: present only when ticket or issue files were excluded.
    ...(excludedCounts(state) ? { excluded: excludedCounts(state) } : {}),
    // T-507: present only when the caller read the roster (handleStatus
    // always does); an absent key means "not read", never "no seats".
    ...(roster ? { roster } : {}),
    // T-537 S5: always present, zeros when there are none. Not in the compact
    // payload, whose schema T-320 pinned.
    checkpoints: checkpointCounts(state.tickets),
    // ISS-1112: open unphased leaves, appended last; the compact payload
    // (T-320's pinned schema) does not gain it.
    ...(unphasedOpenTickets !== undefined ? { unphasedOpenTickets } : {}),
    // ISS-1509 B2: both present only when they have something to say.
    ...duplicateStatusFields(state),
  };

  if (format === "json") {
    return JSON.stringify(successEnvelope(data), null, 2);
  }

  const lines: string[] = [
    `# ${escapeMarkdownInline(state.config.project)}`,
    "",
    `Tickets: ${ticketCompletion(state)}, ${state.blockedCount} blocked`,
    ...checkpointStatusLines(data.checkpoints),
    issueLine(state),
    ...possibleDuplicateStatusLines(state),
    `Notes: ${state.activeNoteCount} active, ${state.archivedNoteCount} archived`,
    `Lessons: ${state.activeLessonCount} active, ${state.deprecatedLessonCount} deprecated`,
    `Handovers: ${state.handoverFilenames.length}`,
    ...excludedStatusLines(state),
    ...rosterStatusLines(roster),
    ...busStatusLines(bus),
    "",
    ...formatConfigHints(state),
    "## Phases",
    "",
  ];
  for (const p of phases) {
    const indicator = p.status === "complete" ? "[x]" : p.status === "inprogress" ? "[~]" : "[ ]";
    const summary = p.phase.summary ?? truncate(p.phase.description, 80);
    lines.push(`${indicator} **${escapeMarkdownInline(p.phase.name)}** (${p.leafCount} tickets) -- ${escapeMarkdownInline(summary)}`);
  }
  if (unphasedOpenTickets !== undefined && unphasedOpenTickets > 0) {
    lines.push(`Unphased (${unphasedOpenTickets}): assign a phase to control roadmap priority`);
  }

  const resumableIds = new Set(resumableSessions.map((session) => session.sessionId));
  const ordinaryActiveSessions = activeSessions.filter((session) => !resumableIds.has(session.sessionId));
  if (ordinaryActiveSessions.length > 0) {
    lines.push("");
    lines.push("## Active Sessions");
    lines.push("");
    // Bounded across the POPULATION: the sessions directory decides how many
    // rows there are, and an unbounded list pushes the scan warnings below it
    // out of view. The JSON payload stays complete.
    lines.push(
      ...boundedLines(
        ordinaryActiveSessions.map((s) => {
          const f = safeSessionFields(s);
          const ticket = f.ticket || "no ticket";
          const owner = s.ownerTask ? ` in a ${s.ownerTask.client === "codex" ? "Codex" : "Claude Code"} task` : "";
          return `- ${ticket} -- ${f.state}${owner} (${f.mode} mode)`;
        }),
        {
          maxLines: MAX_SESSION_ROWS,
          noun: "active sessions",
          fullSetHint: "The complete set is in `activeSessions` of the JSON output.",
        },
      ),
    );
  }

  if (resumableSessions.length > 0) {
    lines.push("");
    lines.push("## Resumable Sessions");
    lines.push("");
    const resumableRows = resumableSessions.map((s) => {
      const f = safeSessionFields(s);
      const ticket = f.ticket || `session ${f.shortId}`;
      // ISS-897: membership in this population does NOT mean resumable. Only a
      // positively EXPIRED lease is. `missing` and `invalid` mean the lease was
      // never established, so announcing recovery for them offers recovery
      // against a liveness nobody observed -- which is what the old wording,
      // "COMPACT recovery available (missing lease)", did for every member.
      return s.leaseState === "expired"
        ? `- ${ticket} -- COMPACT recovery available (expired lease)`
        : `- ${ticket} -- COMPACT, but its lease is ${s.leaseState ?? "unknown"}, so its liveness is undetermined and it is NOT resumable; run \`storybloq session list\``;
    });
    lines.push(
      ...boundedLines(resumableRows, {
        maxLines: MAX_SESSION_ROWS,
        noun: "resumable sessions",
        fullSetHint: "The complete set is in `resumableSessions` of the JSON output.",
      }),
    );
  }

  lines.push(...expiredLeaseSessionsSection(expiredLeaseSessions));
  lines.push(...sessionDiagnosticLines(sessionDiagnostics ?? []));
  lines.push(...arrangementsSection(arrangements));

  for (const setup of state.setupInProgress ?? []) {
    lines.push("");
    lines.push(`Setup ${setup.setupId} is in progress (progress note ${setup.noteId}); resume it with \`storybloq setup-apply --resume --setup ${setup.setupId}\`.`);
  }

  if (state.isEmptyScaffold) {
    lines.push("");
    lines.push(EMPTY_SCAFFOLD_HEADING);
    lines.push("");
    lines.push("This project has been initialized but has no tickets, issues, or handovers yet.");
    lines.push("Run the /story setup flow to analyze your project and create an initial roadmap.");
  }

  return lines.join("\n");
}

/** T-486 U2-3b: the aggregate line's withdrawn split, partial marker (B5) and legacy exclusion (5d). */
function federationTicketNotes(fedState: FederationState): string {
  const parts: string[] = [];
  if (fedState.totalWithdrawnTickets > 0) parts.push(`, ${fedState.totalWithdrawnTickets} withdrawn`);
  if (fedState.partialNodes > 0) parts.push(` (partial: ${fedState.totalExcludedTickets} ticket(s) excluded)`);
  if (fedState.legacyExcludedNodes > 0) parts.push(` (${fedState.legacyExcludedNodes} node(s) on the old counting contract excluded)`);
  return parts.join("");
}

export function formatFederatedStatus(
  fedState: FederationState,
  config: Config,
  format: OutputFormat,
  activeSessions: readonly ActiveSessionSummary[] = [],
  resumableSessions: readonly ActiveSessionSummary[] = [],
  bus?: BusSummary | { readonly enabled: true; readonly error: { readonly code: string; readonly message: string } },
  // T-534: the usage-limit auto-resume is retired and status no longer
  // reports limit stops. The positional slot stays (ignored) so callers
  // passing the later arguments by position are not shifted.
  _retiredLimitStops: readonly unknown[] = [],
  sessionDiagnostics?: readonly SessionScanDiagnostic[],
  // ISS-943: appended last, matching `formatStatus`'s placement, for signature
  // symmetry between the two -- this function is not in `core/index.ts`'s
  // export list and has exactly one in-repo call site, so it carries no
  // external-compatibility risk of its own, but drifting the two functions
  // into different parameter orders for the same concept would be its own
  // hazard.
  expiredLeaseSessions: readonly ActiveSessionSummary[] = [],
  // T-473: appended last, matching `formatStatus`'s placement, same reasons.
  arrangements: StatusArrangements = { items: [], warnings: [] },
  // T-507: appended last, matching `formatStatus`'s placement, same reasons.
  roster?: StatusRoster,
): string {
  // NO ISSUE-FLOW LINE HERE, deliberately, and this comment is the plan's
  // "or an explicit comment saying why not".
  //
  // The window is computed from `discoveredDate` and `resolvedDate` on issue
  // RECORDS. This function receives `FederationState` and `Config`, never a
  // `ProjectState`, and a federated node reaches it as a scan summary carrying
  // `issueCount` and `openIssues` -- COUNTS, not dated records. A window cannot
  // be derived from a count, and summing per-node counts into a "+N opened"
  // would be a fabricated number of exactly the kind this whole ticket exists to
  // prevent. Delivering it properly means re-scanning each node's issue files,
  // which is a separate change and is not in this cut.
  const sanitizedNodes = fedState.nodes.map((node) => ({
    name: node.name,
    rawPath: node.rawPath,
    health: node.health,
    role: node.role,
    summary: node.summary,
    dependsOn: node.dependsOn,
    reachable: node.reachable,
    scanSummary: node.scanSummary,
    ...(node.legacy ? { legacy: node.legacy } : {}),
  }));
  const data = {
    federation: { ...fedState, nodes: sanitizedNodes },
    project: config.project,
    type: config.type,
    // ISS-891: always present, empty when there are none. Omitting them made
    // "no sessions" and "server too old to report sessions" the same observation,
    // so every consumer -- the skill's active-session guard most of all -- had to
    // fail closed and re-verify through the CLI. Presence is now the capability
    // signal and the contents are the answer.
    activeSessions,
    resumableSessions,
    // ISS-943: same always-present, empty-when-none contract as the two
    // populations above.
    expiredLeaseSessions,
    // ISS-897: everything the scan could NOT account for.
    //
    // Serialized ONLY when the caller actually supplied it, which is why this
    // parameter has no default. An empty array is a positive claim -- "the scan
    // ran and concealed nothing" -- and defaulting to one would make every
    // caller that performed NO scan assert a verified-clean result, which is
    // exactly the fail-open the field exists to close. `handleStatus` always
    // passes the scanner's own output, so real status responses always carry it;
    // a bare formatter call omits it, and an absent key means "unknown", not
    // "clean".
    ...(sessionDiagnostics ? { sessionDiagnostics } : {}),
    // `bus` stays conditional, and is NOT the same defect: it is an optional
    // parameter of these exported formatters, not an answer withheld when
    // empty. The CLI always supplies a summary -- busSummary returns one with
    // `enabled: false` for a disabled project rather than undefined -- so its
    // absence here means only that a caller omitted the argument.
    ...(bus ? { bus } : {}),
    // T-473: active-only arrangements, same always-present/empty-when-none
    // convention. `arrangementWarnings` is a separate, purely advisory key --
    // never merged into `sessionDiagnostics` or any other channel this
    // command's exit code reads from.
    arrangements: arrangements.items,
    arrangementWarnings: arrangements.warnings,
    // T-507: present only when the caller read the roster (handleStatus
    // always does); an absent key means "not read", never "no seats".
    ...(roster ? { roster } : {}),
  };

  if (format === "json") {
    return JSON.stringify(successEnvelope(data), null, 2);
  }

  const lines: string[] = [
    `# ${escapeMarkdownInline(fedState.orchestratorProject)} (orchestrator)`,
    "",
    `Federation: ${fedState.nodeCount} nodes (${fedState.reachableCount} reachable${fedState.unreachableCount > 0 ? `, ${fedState.unreachableCount} unreachable` : ""})`,
    `Tickets: ${fedState.totalCompleteTickets}/${fedState.totalTickets} across all nodes${federationTicketNotes(fedState)} | Issues: ${fedState.totalOpenIssues} open`,
    ...rosterStatusLines(roster),
    ...busStatusLines(bus),
    "",
  ];

  const overrides = config.recipeOverrides as Record<string, unknown> | undefined;
  const backends = overrides?.reviewBackends as string[] | undefined;
  if (backends && backends.length > 0) {
    lines.push(`Review backends: ${backends.join(", ")}`);
    lines.push("");
  }

  lines.push("## Nodes");
  lines.push("");
  lines.push("| Node | Health | Tickets | Issues | Last Activity | Role |");
  lines.push("|------|--------|---------|--------|---------------|------|");

  for (const node of fedState.nodes) {
    if (node.legacy) {
      // legacy.at is when the rescan failed, not a handover: the activity cell stays empty.
      lines.push(
        `| ${escapeMarkdownInline(node.name)} | ${escapeMarkdownInline(node.health)} | legacy | -- | -- | ${escapeMarkdownInline(node.role)} |`,
      );
    } else if (node.reachable && node.scanSummary) {
      const s = node.scanSummary;
      const withdrawn = s.withdrawnTickets > 0 ? `, ${s.withdrawnTickets} withdrawn` : "";
      lines.push(
        `| ${escapeMarkdownInline(node.name)} | ${escapeMarkdownInline(node.health)} | ${s.completeTickets}/${s.ticketCount}${withdrawn}${s.partial ? " (partial)" : ""} | ${s.openIssues} open | ${escapeMarkdownInline(s.lastHandoverDate ?? "none")} | ${escapeMarkdownInline(node.role)} |`,
      );
    } else {
      lines.push(
        `| ${escapeMarkdownInline(node.name)} | ${escapeMarkdownInline(node.health)} | -- | -- | unreachable | ${escapeMarkdownInline(node.role)} |`,
      );
    }
  }

  const resumableIds = new Set(resumableSessions.map((session) => session.sessionId));
  const ordinaryActiveSessions = activeSessions.filter((session) => !resumableIds.has(session.sessionId));
  if (ordinaryActiveSessions.length > 0) {
    lines.push("");
    lines.push("## Active Sessions");
    lines.push("");
    // Bounded across the POPULATION: the sessions directory decides how many
    // rows there are, and an unbounded list pushes the scan warnings below it
    // out of view. The JSON payload stays complete.
    lines.push(
      ...boundedLines(
        ordinaryActiveSessions.map((s) => {
          const f = safeSessionFields(s);
          return `- ${f.ticket || "no ticket"} -- ${f.state} (${f.mode} mode)`;
        }),
        {
          maxLines: MAX_SESSION_ROWS,
          noun: "active sessions",
          fullSetHint: "The complete set is in `activeSessions` of the JSON output.",
        },
      ),
    );
  }

  if (resumableSessions.length > 0) {
    lines.push("");
    lines.push("## Resumable Sessions");
    lines.push("");
    const resumableRows = resumableSessions.map((s) => {
      const f = safeSessionFields(s);
      const ticket = f.ticket || `session ${f.shortId}`;
      // Same rule as the standard formatter, and it has to be stated twice
      // because the two build their rows independently (ISS-897). Membership in
      // this population does NOT mean resumable: only a positively EXPIRED
      // lease is. `missing` and `invalid` mean the lease was never established,
      // so announcing recovery for them offers recovery against a liveness
      // nobody observed -- and a federation operator sees only this surface.
      return s.leaseState === "expired"
        ? `- ${ticket} -- COMPACT recovery available (expired lease)`
        : `- ${ticket} -- COMPACT, but its lease is ${s.leaseState ?? "unknown"}, so its liveness is undetermined and it is NOT resumable; run \`storybloq session list\``;
    });
    lines.push(
      ...boundedLines(resumableRows, {
        maxLines: MAX_SESSION_ROWS,
        noun: "resumable sessions",
        fullSetHint: "The complete set is in `resumableSessions` of the JSON output.",
      }),
    );
  }

  lines.push(...expiredLeaseSessionsSection(expiredLeaseSessions));
  lines.push(...sessionDiagnosticLines(sessionDiagnostics ?? []));
  lines.push(...arrangementsSection(arrangements));

  return lines.join("\n");
}

export function formatPhaseList(
  state: ProjectState,
  format: OutputFormat,
): string {
  const phases = phasesWithStatus(state);
  const data = phases.map((p) => ({
    id: p.phase.id,
    label: p.phase.label,
    name: p.phase.name,
    description: p.phase.summary ?? p.phase.description,
    status: p.status,
    leafCount: p.leafCount,
  }));

  if (format === "json") {
    return JSON.stringify(successEnvelope(data), null, 2);
  }

  const lines: string[] = [];
  for (const p of data) {
    const indicator = p.status === "complete" ? "[x]" : p.status === "inprogress" ? "[~]" : "[ ]";
    lines.push(`${indicator} **${escapeMarkdownInline(p.name)}** (${p.id}) -- ${p.leafCount} tickets -- ${escapeMarkdownInline(truncate(p.description, 80))}`);
  }
  return lines.join("\n");
}

export function formatPhaseTickets(
  phaseId: string,
  state: ProjectState,
  format: OutputFormat,
  citedRulingsByTicketId: ReadonlyMap<string, readonly CitationResolution[]> = new Map(),
): string {
  const tickets = state.phaseTickets(phaseId);
  if (format === "json") {
    return JSON.stringify(
      successEnvelope(
        tickets.map((t) => ticketJsonBody(t, { ...checkpointJson(t), citedRulings: citedRulingsForJson(citedRulingsByTicketId.get(t.id) ?? []) })),
      ),
      null,
      2,
    );
  }
  if (tickets.length === 0) return "No tickets in this phase.";
  const lines: string[] = [];
  for (const t of tickets) {
    lines.push(formatTicketOneLiner(t, state));
    const rulingsSection = formatCitedRulingsSection(citedRulingsByTicketId.get(t.id) ?? []);
    if (rulingsSection) lines.push(rulingsSection);
  }
  return lines.join("\n");
}

/** The derived checkpoint view a ticket's JSON carries beside its raw `ownerCheckpoint`; absent when it has none. */
function checkpointJson(ticket: Ticket): { checkpoint?: CheckpointSummary } {
  const summary = checkpointSummary(ticket);
  return summary ? { checkpoint: summary } : {};
}

const checkpointText = (s: string) => escapeMarkdownInline(sanitizeDisplayText(s));

/** One line for a checkpoint, as `checkpoint list` prints it. */
export function formatCheckpointLine(s: CheckpointSummary): string {
  const what = s.kind === "acceptance" ? s.criteria : s.question;
  const parts = [`${checkpointText(s.id)} [checkpoint ${s.state}${s.ready ? ", ready" : ""}]`, checkpointText(s.title)];
  if (s.owner) parts.push(`owner ${checkpointText(s.owner)}`);
  if (what) parts.push(`${s.kind === "acceptance" ? "criteria" : "question"}: ${checkpointText(what)}`);
  parts.push(...guidanceParts(s));
  if (s.expected) parts.push(`expected ${expectedFlags(s)}`);
  if (s.reason) parts.push(`unrecognized: ${checkpointText(s.reason)}`);
  if (s.notice) parts.push(`note: ${checkpointText(s.notice)}`);
  return `- ${parts.join(" | ")}`;
}

/** ISS-1436: the owner-facing guidance, each part only when set. */
function guidanceParts(s: CheckpointSummary): string[] {
  const parts: string[] = [];
  if (s.recommendation !== undefined) parts.push(`Recommended: ${checkpointText(s.recommendation)}`);
  if (s.defaultOnSilence !== undefined) parts.push(`If no answer: ${checkpointText(s.defaultOnSilence)}`);
  if (s.dueAt !== undefined) parts.push(`Due: ${checkpointText(s.dueAt)}${s.pastDue ? " (past due)" : ""}`);
  return parts;
}

/**
 * ISS-1436: `storybloq waiting`, the pending checkpoints oldest first, in
 * owner language: title, question or criteria, the guidance when set, the
 * notice when the checkpoint cannot be approved as stored, then the id.
 */
export function formatWaiting(summaries: readonly CheckpointSummary[], format: OutputFormat): string {
  if (format === "json") return JSON.stringify(successEnvelope({ waiting: summaries }), null, 2);
  if (summaries.length === 0) return "Nothing is waiting on the owner.";
  const lines = [`Waiting on the owner (${summaries.length}), oldest first:`, ""];
  for (const s of summaries) {
    lines.push(`- ${checkpointText(s.title)}`);
    const what = s.kind === "acceptance" ? s.criteria : s.question;
    if (what) lines.push(`  ${s.kind === "acceptance" ? "Criteria" : "Question"}: ${checkpointText(what)}`);
    for (const g of guidanceParts(s)) lines.push(`  ${g}`);
    if (s.notice) lines.push(`  Note: ${checkpointText(s.notice)}`);
    lines.push(`  [${checkpointText(s.id)}]`);
  }
  return lines.join("\n");
}

function expectedFlags(s: CheckpointSummary): string {
  return s.expected ? `--generation ${s.expected.generation} --revision ${s.expected.revision} --digest ${s.expected.digest}` : "";
}

function checkpointDetailLines(s: CheckpointSummary): string[] {
  const lines = ["", "## Owner checkpoint", "", `State: ${s.state}${s.kind ? ` | Kind: ${s.kind}` : ""}${s.owner ? ` | Owner: ${checkpointText(s.owner)}` : ""}`];
  if (s.question !== undefined) lines.push(`Question: ${checkpointText(s.question)}`);
  if (s.criteria !== undefined) lines.push(`Criteria: ${checkpointText(s.criteria)}`);
  lines.push(...guidanceParts(s));
  if (s.expected) lines.push(`Expected state: ${expectedFlags(s)}`);
  if (s.reason) lines.push(`Unrecognized: ${checkpointText(s.reason)}`);
  if (s.notice) lines.push(`Note: ${checkpointText(s.notice)}`);
  return lines;
}

function checkpointStatusLines(c: CheckpointCounts): string[] {
  if (c.pending + c.approved + c.retired + c.unrecognized === 0) return [];
  const unrecognized = c.unrecognized > 0 ? `, ${c.unrecognized} unrecognized` : "";
  const lines = [`Checkpoints: ${c.pending} pending, ${c.approved} approved, ${c.retired} retired${unrecognized}`];
  // ISS-1436: printed only when some are.
  if (c.pastDueWithDefault > 0) lines.push(`${c.pastDueWithDefault} checkpoint${c.pastDueWithDefault === 1 ? "" : "s"} past due with a default`);
  return lines;
}

export function formatTicket(
  ticket: Ticket,
  state: ProjectState,
  format: OutputFormat,
  citedRulings: readonly CitationResolution[] = [],
  /** ISS-1154 2h: `{ actionability, unreadableHandoverCount }` when `withActionability` was requested. JSON-only. */
  extraJsonFields?: Record<string, unknown>,
): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope(ticketJsonBody(ticket, { ...checkpointJson(ticket), citedRulings: citedRulingsForJson(citedRulings), ...extraJsonFields })),
      null,
      2,
    );
  }

  const blocked = state.isBlocked(ticket) ? " [BLOCKED]" : "";
  const lines: string[] = [
    `# ${escapeMarkdownInline(displayIdOf(ticket))}: ${escapeMarkdownInline(ticket.title)}${blocked}`,
    "",
    `Status: ${ticketStatusText(ticket)} | Type: ${ticket.type} | Phase: ${ticket.phase ?? "none"} | Order: ${ticket.order}`,
    `Created: ${ticket.createdDate}${ticket.completedDate ? ` | Completed: ${ticket.completedDate}` : ""}`,
  ];
  if (ticket.blockedBy.length > 0) {
    lines.push(`Blocked by: ${ticket.blockedBy.map((ref) => resolveTicketRefDisplay(ref, state)).join(", ")}`);
  }
  if (ticket.crossNodeBlockedBy && ticket.crossNodeBlockedBy.length > 0) {
    lines.push(`Cross-node blocked by: ${ticket.crossNodeBlockedBy.join(", ")}`);
  }
  if (ticket.parentTicket) {
    lines.push(`Parent: ${resolveTicketRefDisplay(ticket.parentTicket, state)}`);
  }
  const checkpoint = checkpointSummary(ticket);
  if (checkpoint) lines.push(...checkpointDetailLines(checkpoint));
  if (ticket.description) {
    lines.push("", "## Description", "", fencedBlock(ticket.description));
  }
  return lines.join("\n") + formatCitedRulingsSection(citedRulings);
}

export function formatNextTicketOutcome(
  outcome: NextTicketOutcome,
  state: ProjectState,
  format: OutputFormat,
  citedRulings: readonly CitationResolution[] = [],
): string {
  if (format === "json") {
    const enriched =
      outcome.kind === "found"
        ? { ...outcome, ticket: ticketJsonBody(outcome.ticket, { citedRulings: citedRulingsForJson(citedRulings) }) }
        : outcome;
    return JSON.stringify(successEnvelope(enriched), null, 2);
  }

  switch (outcome.kind) {
    case "empty_project":
      return "No phased tickets found.";

    case "all_complete":
      return "All phases complete.";

    case "all_blocked": {
      return `All ${outcome.blockedCount} incomplete tickets in phase "${escapeMarkdownInline(outcome.phaseId)}" are blocked.`;
    }

    case "found": {
      const t = outcome.ticket;
      const lines: string[] = [
        `# Next: ${escapeMarkdownInline(displayIdOf(t))} -- ${escapeMarkdownInline(t.title)}`,
        "",
        `Phase: ${t.phase ?? "none"} | Order: ${t.order} | Type: ${t.type}`,
      ];

      if (outcome.unblockImpact.wouldUnblock.length > 0) {
        const ids = outcome.unblockImpact.wouldUnblock.map((u) => displayIdOf(u)).join(", ");
        lines.push(`Completing this unblocks: ${ids}`);
      }

      if (outcome.umbrellaProgress) {
        const p = outcome.umbrellaProgress;
        lines.push(`Parent progress: ${p.complete}/${p.total} complete${p.withdrawn ? `, ${p.withdrawn} withdrawn` : ""} (${p.status})`);
      }

      if (t.description) {
        lines.push("", fencedBlock(t.description));
      }

      return lines.join("\n") + formatCitedRulingsSection(citedRulings);
    }
  }
}

export function formatNextTicketsOutcome(
  outcome: NextTicketsOutcome,
  state: ProjectState,
  format: OutputFormat,
  citedRulingsByTicketId: ReadonlyMap<string, readonly CitationResolution[]> = new Map(),
): string {
  if (format === "json") {
    const enriched =
      outcome.kind === "found"
        ? {
            ...outcome,
            candidates: outcome.candidates.map((c) => ({
              ...c,
              ticket: ticketJsonBody(c.ticket, { citedRulings: citedRulingsForJson(citedRulingsByTicketId.get(c.ticket.id) ?? []) }),
            })),
          }
        : outcome;
    return JSON.stringify(successEnvelope(enriched), null, 2);
  }

  switch (outcome.kind) {
    case "empty_project":
      return "No phased tickets found.";

    case "all_complete":
      return "All phases complete.";

    case "all_blocked": {
      const details = outcome.phases
        .map((p) => `${escapeMarkdownInline(p.phaseId)} (${p.blockedCount} blocked)`)
        .join(", ");
      return `All incomplete tickets are blocked across ${outcome.phases.length} phase${outcome.phases.length === 1 ? "" : "s"}: ${details}`;
    }

    case "found": {
      const { candidates, skippedBlockedPhases } = outcome;
      const lines: string[] = [];

      for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i]!;
        const t = c.ticket;

        if (i > 0) lines.push("", "---", "");

        // Single candidate: use # Next: format; multiple: use numbered format
        const tLabel = displayIdOf(t);
        if (candidates.length === 1) {
          lines.push(`# Next: ${escapeMarkdownInline(tLabel)} -- ${escapeMarkdownInline(t.title)}`);
        } else {
          lines.push(`# ${i + 1}. ${escapeMarkdownInline(tLabel)} -- ${escapeMarkdownInline(t.title)}`);
        }
        lines.push("", `Phase: ${t.phase ?? "none"} | Order: ${t.order} | Type: ${t.type}`);

        if (c.unblockImpact.wouldUnblock.length > 0) {
          const ids = c.unblockImpact.wouldUnblock.map((u) => displayIdOf(u)).join(", ");
          lines.push(`Completing this unblocks: ${ids}`);
        }

        if (c.umbrellaProgress) {
          const p = c.umbrellaProgress;
          lines.push(`Parent progress: ${p.complete}/${p.total} complete${p.withdrawn ? `, ${p.withdrawn} withdrawn` : ""} (${p.status})`);
        }

        if (t.description) {
          lines.push("", fencedBlock(t.description));
        }
        const rulingsSection = formatCitedRulingsSection(citedRulingsByTicketId.get(t.id) ?? []);
        if (rulingsSection) lines.push(rulingsSection);
      }

      if (skippedBlockedPhases.length > 0) {
        const details = skippedBlockedPhases
          .map((p) => `${escapeMarkdownInline(p.phaseId)} (${p.blockedCount} blocked)`)
          .join(", ");
        lines.push("", "---", "", `Skipped blocked phases: ${details}`);
      }

      return lines.join("\n");
    }
  }
}

/**
 * T-481: the priority and waitingOn mark on an md list line, shown only when
 * the item carries a non-default value, so a ledger that never sets either
 * lists exactly as before.
 */
function priorityMark(item: { readonly priority?: unknown; readonly waitingOn?: unknown }): string {
  const parts: string[] = [];
  const priority = effectivePriority(item);
  if (priority !== "p2") parts.push(priority);
  const waitingOn = effectiveWaitingOn(item);
  if (waitingOn !== "none") parts.push(`waiting on ${waitingOn}`);
  return parts.length > 0 ? ` [${parts.join("; ")}]` : "";
}

export function formatTicketList(
  tickets: readonly Ticket[],
  format: OutputFormat,
  citedRulingsByTicketId: ReadonlyMap<string, readonly CitationResolution[]> = new Map(),
): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope(
        tickets.map((t) => ticketJsonBody(t, { ...checkpointJson(t), citedRulings: citedRulingsForJson(citedRulingsByTicketId.get(t.id) ?? []) })),
      ),
      null,
      2,
    );
  }
  if (tickets.length === 0) return "No tickets found.";
  const lines: string[] = [];
  for (const t of tickets) {
    const status = t.status === "complete" ? "[x]" : t.status === "inprogress" ? "[~]" : "[ ]";
    const checkpoint = checkpointSummary(t);
    const mark = checkpoint ? ` [checkpoint ${checkpoint.state}]` : "";
    lines.push(`${status} ${displayIdOf(t)}: ${escapeMarkdownInline(t.title)}${withdrawnMark(t)}${mark}${priorityMark(t)} (${t.phase ?? "none"})`);
    const rulingsSection = formatCitedRulingsSection(citedRulingsByTicketId.get(t.id) ?? []);
    if (rulingsSection) lines.push(rulingsSection);
  }
  return lines.join("\n");
}

export function formatIssue(
  issue: Issue,
  format: OutputFormat,
  state?: ProjectState,
  citedRulings: readonly CitationResolution[] = [],
  /** ISS-1154 2h: `{ actionability, unreadableHandoverCount }` when `withActionability` was requested. JSON-only. */
  extraJsonFields?: Record<string, unknown>,
): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope(issueJsonBody(issue, { citedRulings: citedRulingsForJson(citedRulings), ...extraJsonFields })),
      null,
      2,
    );
  }

  const lines: string[] = [
    `# ${escapeMarkdownInline(displayIdOf(issue))}: ${escapeMarkdownInline(issue.title)}`,
    "",
    `Status: ${issueStatusLabel(issue)} | Severity: ${issue.severity} | Phase: ${issue.phase ?? "none"} | Order: ${issue.order ?? "none"}`,
    `Components: ${issue.components.join(", ") || "none"}`,
    `Discovered: ${issue.discoveredDate}${issue.resolvedDate ? ` | Resolved: ${issue.resolvedDate}` : ""}`,
  ];
  if (issue.disposition) {
    const evidence = dispositionEvidenceView(issue);
    const detail = evidence.state === "effective"
      ? `: ${escapeMarkdownInline(evidence.reason!)} [${escapeMarkdownInline(evidence.ref!)}]`
      : "";
    lines.push(`Disposition: ${issue.disposition}${detail}`);
  }
  if (issue.duplicateOf) {
    lines.push(`Duplicate of: ${issue.duplicateOf}`);
  }
  if (issue.location.length > 0) {
    lines.push(`Location: ${issue.location.join(", ")}`);
  }
  if (issue.sourceRefs && issue.sourceRefs.length > 0) {
    const refs = issue.sourceRefs.map((ref) => {
      const end = ref.endLine ?? ref.startLine;
      const revision = ref.revision ? ` @ ${ref.revision.slice(0, 12)}` : "";
      const review = ref.reviewId ? ` [${ref.reviewId}]` : "";
      return `${ref.path}:${ref.startLine}-${end}${revision}${review}`;
    });
    lines.push(`Source evidence: ${refs.join(", ")}`);
  }
  if (issue.relatedTickets.length > 0) {
    const display = state
      ? issue.relatedTickets.map((ref) => resolveTicketRefDisplay(ref, state)).join(", ")
      : issue.relatedTickets.join(", ");
    lines.push(`Related: ${display}`);
  }
  lines.push("", "## Impact", "", fencedBlock(issue.impact));
  lines.push(...possibleDuplicateGetLines(issue, state?.issues ?? []));
  lines.push(...formatAddendaSection(issue));
  if (issue.resolution) {
    lines.push("", "## Resolution", "", fencedBlock(issue.resolution));
  }
  return lines.join("\n") + formatCitedRulingsSection(citedRulings);
}

export function formatIssueList(
  issues: readonly Issue[],
  format: OutputFormat,
  citedRulingsByIssueId: ReadonlyMap<string, readonly CitationResolution[]> = new Map(),
): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope(
        issues.map((i) => issueJsonBody(i, { citedRulings: citedRulingsForJson(citedRulingsByIssueId.get(i.id) ?? []) })),
      ),
      null,
      2,
    );
  }
  if (issues.length === 0) return "No issues found.";
  const lines: string[] = [];
  for (const i of issues) {
    const status = i.status === "resolved" ? "[x]" : "[ ]";
    const kind = effectiveResolutionKind(i);
    const tags = `${kind ? ` (${kind})` : ""}${i.disposition ? ` {${i.disposition}}` : ""}`;
    lines.push(`${status} ${displayIdOf(i)} [${i.severity}]: ${escapeMarkdownInline(i.title)} (${i.phase ?? "none"})${tags}${priorityMark(i)}`);
    const rulingsSection = formatCitedRulingsSection(citedRulingsByIssueId.get(i.id) ?? []);
    if (rulingsSection) lines.push(rulingsSection);
  }
  return lines.join("\n");
}

/**
 * T-486 U2: a blocker ref's release, additive to its stored status. A missing
 * or ambiguous ref does not release and carries no withdrawal reason.
 */
function blockerRelease(state: ProjectState, ref: string): { releases: boolean; reason: DependencyReleaseReason | null; detail: string[] } {
  const resolved = state.resolveTicketRef(ref);
  if (resolved.kind !== "found") return { releases: false, reason: null, detail: [] };
  const release = state.dependencyRelease(resolved.item);
  return { releases: release.releases, reason: release.reason, detail: [...release.detail] };
}

/**
 * T-486 U2-4: the cross-node half of `ticket blocked`: each ref's live
 * status, and for an unresolved ref the cached value, labelled stale.
 */
export interface BlockedCrossNodeView {
  readonly statuses: ReadonlyMap<string, CrossNodeRefStatus>;
  readonly cached?: Readonly<Record<string, string>>;
  readonly scannedAt?: string;
}

function crossNodeBlockerText(ref: string, view: BlockedCrossNodeView): string {
  const status = view.statuses.get(ref);
  if (!status || !status.resolved) {
    const cached = view.cached?.[ref];
    const stale = cached && cached !== "unresolved" ? `; cached ${cached}, stale (scanned ${view.scannedAt ?? "unknown"})` : "";
    return `${ref} (unresolved: ${status ? status.reason : "not observed"}${stale})`;
  }
  const node = ref.slice(0, ref.indexOf(":"));
  if (status.status === "withdrawn") return `${ref} (withdrawn in node "${node}"; retarget or remove the edge)`;
  if (status.status === "withheld") return `${ref} (withheld: withdrawn work under it: ${status.detail.join(", ")}; retarget or remove the edge)`;
  return `${ref} (${status.status})`;
}

function crossNodeBlockerJson(ref: string, view: BlockedCrossNodeView): Record<string, unknown> {
  const status = view.statuses.get(ref);
  if (!status || !status.resolved) {
    const cached = view.cached?.[ref];
    return {
      ref, status: "unresolved", reason: status ? status.reason : "not observed",
      ...(cached && cached !== "unresolved" ? { cached, stale: true, scannedAt: view.scannedAt ?? null } : {}),
    };
  }
  return { ref, status: status.status, ...("detail" in status ? { detail: status.detail } : {}) };
}

export function formatBlockedTickets(
  tickets: readonly Ticket[],
  state: ProjectState,
  format: OutputFormat,
  citedRulingsByTicketId: ReadonlyMap<string, readonly CitationResolution[]> = new Map(),
  crossNode?: BlockedCrossNodeView,
): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope(
        tickets.map((t) => ticketJsonBody(t, {
          blockers: t.blockedBy.map((bid) => ({
            id: bid,
            status: state.ticketByID(bid)?.status ?? "unknown",
            ...blockerRelease(state, bid),
          })),
          ...(crossNode && (t.crossNodeBlockedBy ?? []).length > 0
            ? { crossNodeBlockers: (t.crossNodeBlockedBy ?? []).map((ref) => crossNodeBlockerJson(ref, crossNode)) }
            : {}),
          citedRulings: citedRulingsForJson(citedRulingsByTicketId.get(t.id) ?? []),
        })),
      ),
      null,
      2,
    );
  }
  if (tickets.length === 0) return "No blocked tickets.";
  const lines: string[] = [];
  for (const t of tickets) {
    const blockerInfo = t.blockedBy
      .map((bid) => {
        const resolved = state.resolveTicketRef(bid);
        if (resolved.kind === "found") {
          const release = state.dependencyRelease(resolved.item);
          if (release.reason === "withdrawn") return `${displayIdOf(resolved.item)} (withdrawn)`;
          if (release.reason === "withheld") {
            const under = release.detail.map((id) => {
              const leaf = state.ticketByID(id);
              return leaf ? displayIdOf(leaf) : id;
            });
            return `${displayIdOf(resolved.item)} (umbrella, withdrawn work under it: ${under.join(", ")})`;
          }
          if (release.reason === "incomplete") {
            return `${displayIdOf(resolved.item)} (held by ticket files the loader could not accept: ${release.detail.join(", ")})`;
          }
          return `${displayIdOf(resolved.item)} (${resolved.item.status})`;
        }
        return `${bid} (unknown)`;
      })
      .concat(crossNode ? (t.crossNodeBlockedBy ?? []).map((ref) => crossNodeBlockerText(ref, crossNode)) : [])
      .join(", ");
    lines.push(`${displayIdOf(t)}: ${escapeMarkdownInline(t.title)} -- blocked by: ${blockerInfo}`);
    const rulingsSection = formatCitedRulingsSection(citedRulingsByTicketId.get(t.id) ?? []);
    if (rulingsSection) lines.push(rulingsSection);
  }
  return lines.join("\n");
}

/** Findings listed per group before the remainder is summarized (ISS-890). */
export const VALIDATION_GROUP_LIST_LIMIT = 10;

const VALIDATION_LEVEL_ORDER = { error: 0, warning: 1, info: 2 } as const;

const VALIDATION_LEVEL_PREFIX = { error: "ERROR", warning: "WARN", info: "INFO" } as const;

/**
 * Orders finding groups so the specific sits above the systemic (ISS-890).
 *
 * Level first, so an error is never below a warning. Within a level, SMALLEST
 * group first: a finding that occurs three times is a specific defect you go and
 * fix, while one that occurs ninety-two times is a pattern you triage as a batch,
 * and reading it line by line tells you nothing the count did not. Sorting by
 * count rather than by code keeps that true whichever code happens to be the bulk
 * one in a given project. Ties break on code so the output is deterministic.
 */
function compareValidationGroups(
  a: { level: ValidationLevel; code: string; findings: ValidationFinding[] },
  b: { level: ValidationLevel; code: string; findings: ValidationFinding[] },
): number {
  const byLevel = VALIDATION_LEVEL_ORDER[a.level] - VALIDATION_LEVEL_ORDER[b.level];
  if (byLevel !== 0) return byLevel;
  const byCount = a.findings.length - b.findings.length;
  if (byCount !== 0) return byCount;
  return a.code.localeCompare(b.code);
}

export function formatValidation(
  result: ValidationResult,
  format: OutputFormat,
): string {
  if (format === "json") {
    // Always complete: grouping and the per-group list limit below are a reading
    // aid for humans, never a filter on what the data says.
    return JSON.stringify(successEnvelope(result), null, 2);
  }

  const lines: string[] = [
    result.valid ? "Validation passed." : "Validation failed.",
    `Errors: ${result.errorCount} | Warnings: ${result.warningCount} | Info: ${result.infoCount}`,
  ];

  if (result.findings.length > 0) {
    // Grouped by code rather than printed flat (ISS-890). A flat list makes a
    // handful of actionable findings visually indistinguishable from a hundred
    // lines of accumulated drift, so the actionable ones stop being read.
    const groups = new Map<string, { level: ValidationLevel; code: string; findings: ValidationFinding[] }>();
    for (const finding of result.findings) {
      const key = `${finding.level}:${finding.code}`;
      const group = groups.get(key);
      if (group) group.findings.push(finding);
      else groups.set(key, { level: finding.level, code: finding.code, findings: [finding] });
    }

    for (const group of [...groups.values()].sort(compareValidationGroups)) {
      const prefix = VALIDATION_LEVEL_PREFIX[group.level];
      const count = group.findings.length;
      lines.push("");
      lines.push(`## ${group.code} -- ${count} ${count === 1 ? "finding" : "findings"}`);

      // Errors are never abbreviated: they are what makes validation fail, so
      // every one has to be readable without a second command.
      const limit = group.level === "error" ? count : VALIDATION_GROUP_LIST_LIMIT;
      for (const finding of group.findings.slice(0, limit)) {
        const entity = finding.entity ? `[${escapeMarkdownInline(finding.entity)}] ` : "";
        lines.push(`${prefix}: ${entity}${escapeMarkdownInline(finding.message)}`);
      }
      const hidden = count - Math.min(count, limit);
      if (hidden > 0) {
        // Stated, never silent: an abbreviated group says exactly how much it is
        // holding back and where the rest is.
        lines.push(`... and ${hidden} more. Run \`storybloq validate --format json\` for the full list.`);
      }
    }
  }

  return lines.join("\n");
}

export function formatLedgerIntegrity(
  result: LedgerIntegrityResult,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(result), null, 2);
  }

  const lines = [
    result.valid ? "Ledger integrity passed." : "Ledger integrity failed.",
    `Scanned: ${result.scannedFiles} JSON file(s) | Errors: ${result.errorCount}`,
    `Critical: ${result.criticalErrorCount} | Items: ${result.itemErrorCount} | Auxiliary: ${result.auxiliaryErrorCount}`,
  ];
  if (result.skippedSymlinks > 0) {
    lines.push(`Skipped symlinks: ${result.skippedSymlinks}`);
  }
  if (result.findings.length > 0) {
    lines.push("");
    for (const finding of result.findings) {
      const position = finding.line
        ? ` at line ${finding.line}${finding.column ? `, column ${finding.column}` : ""}`
        : "";
      lines.push(
        `ERROR [${finding.classification}] ${escapeMarkdownInline(finding.file)}${position}: ${escapeMarkdownInline(finding.message)}`,
      );
    }
  }
  return lines.join("\n");
}

export function formatBlockerList(
  roadmap: Roadmap,
  format: OutputFormat,
  waiting?: WaitingInventory,
): string {
  if (format === "json") {
    return JSON.stringify(
      {
        ...successEnvelope(
          roadmap.blockers.map((b) => ({
            name: b.name,
            cleared: isBlockerCleared(b),
            note: b.note ?? null,
            createdDate: b.createdDate ?? null,
            clearedDate: b.clearedDate ?? null,
          })),
        ),
        // T-481: data stays the blocker array; the waiting inventory travels beside it.
        ...(waiting ? { waiting } : {}),
      },
      null,
      2,
    );
  }

  const waitingLines = waiting ? formatWaitingSection(waiting, "## Waiting on a role") : [];
  if (roadmap.blockers.length === 0 && waitingLines.length === 0) return "No blockers.";
  const lines: string[] = [];
  for (const b of roadmap.blockers) {
    const status = isBlockerCleared(b) ? "[x]" : "[ ]";
    const note = b.note ? ` -- ${escapeMarkdownInline(b.note)}` : "";
    lines.push(`${status} ${escapeMarkdownInline(b.name)}${note}`);
  }
  if (waitingLines.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(...waitingLines);
  }
  return lines.join("\n");
}

// --- T-481: the waiting inventory ---

function waitingLabel(item: WaitingItem): string {
  return `${escapeMarkdownInline(displayIdOf(item))}${item.umbrella ? " (umbrella)" : ""}`;
}

/** One line for ticket next, or null when nothing waits. */
export function formatWaitingSummary(waiting: WaitingInventory): string | null {
  const parts: string[] = [];
  if (waiting.owner.length > 0) {
    parts.push(`${waiting.owner.length} wait on the owner: ${waiting.owner.map(waitingLabel).join(", ")}`);
  }
  if (waiting.external.length > 0) {
    const verb = parts.length > 0 ? "" : " wait";
    parts.push(`${waiting.external.length}${verb} on an external party: ${waiting.external.map(waitingLabel).join(", ")}`);
  }
  return parts.length > 0 ? `Waiting, not offered: ${parts.join("; ")}.` : null;
}

/** A markdown section naming each waiting item under its role; empty when nothing waits. */
export function formatWaitingSection(waiting: WaitingInventory, heading: string): string[] {
  if (waiting.owner.length === 0 && waiting.external.length === 0) return [];
  const lines = [heading, ""];
  for (const item of waiting.owner) lines.push(`- ${waitingLabel(item)}: ${escapeMarkdownInline(item.title)} (waits on the owner)`);
  for (const item of waiting.external) lines.push(`- ${waitingLabel(item)}: ${escapeMarkdownInline(item.title)} (waits on an external party)`);
  return lines;
}

export function formatNote(
  note: Note,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(note), null, 2);
  }

  const title = note.title ?? `${note.createdDate} -- ${displayIdOf(note)}`;
  const statusBadge = note.status === "archived" ? " (archived)" : "";
  const lines: string[] = [
    `# ${escapeMarkdownInline(title)}${statusBadge}`,
    "",
    `Status: ${note.status}`,
  ];
  if (note.tags.length > 0) {
    lines.push(`Tags: ${note.tags.join(", ")}`);
  }
  lines.push(`Created: ${note.createdDate} | Updated: ${note.updatedDate}`);
  lines.push("", fencedBlock(note.content));
  return lines.join("\n");
}

export function formatNoteList(
  notes: readonly Note[],
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(notes), null, 2);
  }
  if (notes.length === 0) return "No notes found.";
  const lines: string[] = [];
  for (const n of notes) {
    const title = n.title ?? displayIdOf(n);
    const status = n.status === "archived" ? "[x]" : "[ ]";
    const tagInfo = n.status === "archived"
      ? " (archived)"
      : n.tags.length > 0
        ? ` (${n.tags.join(", ")})`
        : "";
    lines.push(`${status} ${displayIdOf(n)}: ${escapeMarkdownInline(title)}${tagInfo}`);
  }
  return lines.join("\n");
}

export function formatNoteCreateResult(
  note: Note,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(note), null, 2);
  }
  const displayId = displayIdOf(note);
  return `Created note ${displayId}: ${note.title ?? displayId}`;
}

export function formatNoteUpdateResult(
  note: Note,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(note), null, 2);
  }
  const displayId = displayIdOf(note);
  return `Updated note ${displayId}: ${note.title ?? displayId}`;
}

export function formatNoteDeleteResult(
  id: string,
  format: OutputFormat,
  alreadyDeleted = false,
): string {
  // ISS-757: team-mode re-delete of a tombstoned note is a silent success
  // (exit 0) that preserves the existing tombstone; surface it distinctly.
  if (format === "json") {
    return JSON.stringify(
      successEnvelope({ id, deleted: true, ...(alreadyDeleted ? { alreadyDeleted: true } : {}) }),
      null,
      2,
    );
  }
  if (alreadyDeleted) {
    return `Note ${id} is already deleted; existing tombstone preserved.`;
  }
  return `Deleted note ${id}.`;
}

// --- Arrangement formatters (T-473) ---

export function formatArrangement(
  arrangement: Arrangement,
  format: OutputFormat,
  citedRulings: readonly CitationResolution[] = [],
  coordination?: DuetView,
): string {
  // ISS-1191: capacity is reported on every read, so a pen sees the wall
  // approaching instead of discovering it as a refused write.
  const capacity = arrangementCapacity(arrangement);
  if (format === "json") {
    return JSON.stringify(successEnvelope({ ...arrangement, capacity, citedRulings: citedRulingsForJson(citedRulings), ...(coordination && { state: coordination.state, route: coordination.route }) }), null, 2);
  }
  const parties = arrangement.parties.map((p) => `${p.role} (${p.client})`).join(", ");
  const lines: string[] = [
    `# Arrangement ${escapeMarkdownInline(arrangement.id)} [${arrangement.lifecycle}]`,
    "",
    `Capacity: ${capacity.bytes} of ${capacity.max} bytes (${capacity.pct}%); checkpoint ${capacity.checkpointBytes}`,
    `Bounds: ${escapeMarkdownInline(arrangement.bounds.join(", "))}`,
    `Parties: ${escapeMarkdownInline(parties)}`,
    `Unreachability (irreversible): ${arrangement.unreachability.onIrreversibleWork}`,
  ];
  // ISS-1448: when the record was last written is stated, never implied by
  // "active" or by a "current" route.
  if (arrangement.updatedAt) lines.push(`Last write: ${escapeMarkdownInline(localDateOf(new Date(arrangement.updatedAt)))}`);
  if (coordination) lines.push("", ...duetCoordinationLines(coordination, arrangement.lifecycle === "active"));
  return lines.join("\n") + formatCitedRulingsSection(citedRulings);
}

/**
 * ISS-1448: open work piles up silently when nothing names it, and open
 * assignments are exactly what compaction keeps in full and rotate carries.
 * One line, derived from status alone: a count, the oldest, and how to
 * resolve. Nothing is inferred from commits, bounds, scope text or age.
 */
export function openAssignmentsLine(assignments: NonNullable<DuetView["state"]>["assignments"]): string | null {
  const open = assignments.filter((a) => a.status !== "resolved");
  if (open.length === 0) return null;
  const oldest = [...open].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]!;
  const oldestId = assignmentIdOf(oldest);
  return `Open assignments: ${open.length} (oldest ${oldestId}, ${localDateOf(new Date(oldest.createdAt))}). Compaction keeps open work in full and rotate carries it. Resolve finished work in one write with a resolve event (reportId and evidence); an assignment already awaiting review is resolved by a review that acknowledges its latest reportId.`;
}

function duetCoordinationLines(view: DuetView, active = true): string[] {
  const safe = (text: string) => escapeMarkdownDocumentStrict(sanitizeDisplayText(text));
  const lines = [`Communication: ${safe(view.route.status)}${view.route.mode ? ` (${safe(view.route.mode)})` : ""}`];
  if (view.route.reason) lines.push(safe(view.route.reason));
  if (view.state) {
    lines.push(`Coordination session: ${safe(view.state.start.sessionId)}; revision: ${view.state.revision}`, `Handshake nonce: ${safe(view.state.nonce)}`);
    const open = active ? openAssignmentsLine(view.state.assignments) : null;
    if (open) lines.push(safe(open));
    for (const assignment of view.state.assignments.slice(0, 20)) {
      // ISS-1191: a compacted assignment kept its identity and status, not
      // its scope text -- say so rather than printing an empty scope.
      const detail = isCompactedAssignment(assignment) ? "compacted resolved history" : safe(assignment.input.scope.slice(0, 240));
      lines.push(`- ${safe(assignmentIdOf(assignment))}: ${safe(assignment.status)}; ${detail}`);
    }
    if (view.state.assignments.length > 20) lines.push(`(${view.state.assignments.length - 20} more assignments)`);
    lines.push("Full runtime, events, obligations and cursors: arrangement get with format json. Route readiness does not grant write authority.");
  }
  return lines;
}

export function formatDuetCoordination(view: DuetView, format: OutputFormat): string {
  return format === "json" ? JSON.stringify(successEnvelope(view), null, 2) : formatArrangement(view.arrangement, format, [], view);
}

/** ISS-1191: what `storybloq arrangement compact` reports. */
export function formatArrangementCompactResult(result: ArrangementCompactResult, format: OutputFormat): string {
  const { view, changed, before, after } = result;
  if (format === "json") {
    return JSON.stringify(successEnvelope({ id: view.arrangement.id, changed, before, after, route: view.route }), null, 2);
  }
  if (!changed) {
    return `Arrangement ${escapeMarkdownInline(view.arrangement.id)} is already compact: ${before.bytes} of ${before.max} bytes (${before.pct}%).`;
  }
  return [
    `Compacted arrangement ${escapeMarkdownInline(view.arrangement.id)}.`,
    `Before: ${before.bytes} bytes (${before.pct}%), checkpoint ${before.checkpointBytes}`,
    `After: ${after.bytes} bytes (${after.pct}%), checkpoint ${after.checkpointBytes}`,
    `Communication: ${escapeMarkdownInline(sanitizeDisplayText(view.route.status))}`,
  ].join("\n");
}

/** ISS-1191: what `storybloq arrangement rotate` reports. */
export function formatArrangementRotateResult(result: ArrangementRotateResult, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope({
      id: result.predecessor.id,
      successor: result.successorId,
      alreadyRotated: result.alreadyRotated,
      carriedAssignments: result.carriedAssignments,
      carriedEarmarks: result.carriedEarmarks,
    }), null, 2);
  }
  const successor = escapeMarkdownInline(result.successorId);
  if (result.alreadyRotated) {
    return `Arrangement ${escapeMarkdownInline(result.predecessor.id)} was already rotated; its successor is ${successor}.`;
  }
  return [
    `Rotated ${escapeMarkdownInline(result.predecessor.id)} into ${successor}.`,
    `Carried assignments: ${result.carriedAssignments.length === 0 ? "none" : escapeMarkdownInline(result.carriedAssignments.join(", "))}`,
    `Carried earmarks: ${result.carriedEarmarks.length === 0 ? "none" : escapeMarkdownInline(result.carriedEarmarks.join(", "))}`,
    `History stays in the closed arrangement; coordinate against ${successor} from now on.`,
  ].join("\n");
}

const REBIND_LIVENESS_NOTE = "Liveness is machine-local: a pen on another machine reads as not live, so this rebind is an attributed claim backed by the evidence above.";

/** ISS-1290: what `storybloq arrangement rebind` reports. */
export function formatArrangementRebindResult(result: ArrangementRebindResult, format: OutputFormat): string {
  const who = (i: { client: string; id: string }) => `${i.client}:${i.id}`;
  if (format === "json") {
    return JSON.stringify(successEnvelope({
      id: result.predecessor.id,
      successor: result.successorId,
      role: result.role,
      from: result.from,
      to: result.to,
      recordedBy: result.recordedBy,
      penLiveness: result.penLiveness,
      liveness: { observed: result.penLiveness, scope: "machine-local", cause: result.livenessCause, note: REBIND_LIVENESS_NOTE },
      carriedAssignments: result.carriedAssignments,
      archivedAssignments: result.archivedAssignments,
      carriedEarmarks: result.carriedEarmarks,
      coordinationSession: null,
      next: "start",
    }), null, 2);
  }
  const successor = escapeMarkdownInline(result.successorId);
  const list = (ids: readonly string[]) => ids.length === 0 ? "none" : escapeMarkdownInline(ids.join(", "));
  const observed = result.penLiveness === "live" ? "live"
    : result.penLiveness === "inconclusive" ? `inconclusive (${escapeMarkdownInline(sanitizeDisplayText(result.livenessCause ?? "unknown cause"))})`
    : "not observed on this machine";
  return [
    `Rebound ${result.role} of ${escapeMarkdownInline(result.predecessor.id)} into ${successor}: ${escapeMarkdownInline(who(result.from))} -> ${escapeMarkdownInline(who(result.to))}.`,
    `Recorded by ${escapeMarkdownInline(who(result.recordedBy))}; evidence: ${escapeMarkdownInline(sanitizeDisplayText(result.evidence, MAX_PROSE_LENGTH))}.`,
    `Pen liveness: ${observed}. ${REBIND_LIVENESS_NOTE}`,
    `Carried assignments: ${list(result.carriedAssignments)}`,
    `Archived ids (still refused): ${list(result.archivedAssignments)}`,
    `Carried earmarks: ${list(result.carriedEarmarks)}`,
    `No coordination session was copied. The new pen runs start on ${successor} and proves the return route before dispatch.`,
  ].join("\n");
}

export function formatArrangementList(
  arrangements: readonly Arrangement[],
  format: OutputFormat,
  citedRulingsByArrangementId: ReadonlyMap<string, readonly CitationResolution[]> = new Map(),
): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope(
        arrangements.map((a) => ({ ...a, citedRulings: citedRulingsForJson(citedRulingsByArrangementId.get(a.id) ?? []) })),
      ),
      null,
      2,
    );
  }
  if (arrangements.length === 0) return "No arrangements found.";
  return arrangements
    .map((a) => {
      const parties = a.parties.map((p) => p.role).join("/");
      return `- ${escapeMarkdownInline(a.id)} [${a.lifecycle}] (${escapeMarkdownInline(parties)}) -- bounds: ${escapeMarkdownInline(a.bounds.join(", "))}`;
    })
    .join("\n");
}

export function formatArrangementCreateResult(
  arrangement: Arrangement,
  format: OutputFormat,
  citedRulings: readonly CitationResolution[] = [],
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope({ ...arrangement, citedRulings: citedRulingsForJson(citedRulings) }), null, 2);
  }
  return `Created arrangement ${arrangement.id}.`;
}

export function formatArrangementUpdateResult(
  arrangement: Arrangement,
  format: OutputFormat,
  citedRulings: readonly CitationResolution[] = [],
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope({ ...arrangement, citedRulings: citedRulingsForJson(citedRulings) }), null, 2);
  }
  return `Updated arrangement ${arrangement.id} [${arrangement.lifecycle}].`;
}

// --- Gate-ack formatters (T-474) ---

// --- Ruling formatters (T-476) ---

/**
 * T-522: what `ruling get` shows beyond the record and its chain status. All
 * optional so every pre-existing caller renders exactly as before.
 */
export interface RulingViewExtras {
  readonly lifecycle?: RulingLifecycle;
  readonly reasons?: readonly LifecycleReason[];
  /** Ids of proposals whose `proposesToSupersede` names this ruling. */
  readonly proposalsAgainst?: readonly string[];
  /** T-567: the ending on the operation date (recorded or derived from expiresOn), or null. */
  readonly ending?: EndingView | null;
  /** T-567: rulings whose `extends` names this one (derived, never stored). */
  readonly extendedBy?: readonly string[];
}

/** T-567: one line describing an ending, for every Markdown surface. */
export function endingText(ending: EndingView): string {
  if (ending.source === "date") return `expired by expiresOn ${ending.expiresOn}`;
  return `${ending.kind} on ${ending.date} (${ending.reason}), recorded by ${ending.recordedBy.client}/${ending.recordedBy.id}`;
}

export function formatRuling(
  ruling: Ruling,
  format: OutputFormat,
  resolution?: CitationResolution,
  extras: RulingViewExtras = {},
): string {
  const rendered = resolution ? renderCitation(resolution) : undefined;
  const lifecycle = extras.lifecycle;
  // The revision is what `ruling accept --revision` must quote: the digest of
  // the payload as it is on disk right now. Shown for every record whose
  // caller supplied a lifecycle (the `get` surface) so a reader can check an
  // acceptance by hand; a caller that passes no extras renders as in 1.15.
  const revision = lifecycle !== undefined ? payloadDigest(ruling) : undefined;
  if (format === "json") {
    // Codex round-3 finding 4: the caveat must be unconditional at the TOP
    // level too -- relying on chainStatus.current.caveat (renderCitation's
    // "resolved" case only) means an indeterminate/missing/unreadable/branch/
    // cycle resolution -- or no resolution at all -- exposed the ruling's
    // attribution with no caveat anywhere in the JSON output.
    return JSON.stringify(
      successEnvelope({
        ...ruling,
        attributionCaveat: rulingAttributionCaveat(ruling.recordedBy),
        chainStatus: rendered ?? null,
        ...(lifecycle !== undefined && { lifecycle, displayState: displayStateOf(lifecycle, extras.ending ?? null), revision }),
        ...(extras.ending !== undefined && { endingView: extras.ending }),
        ...(extras.extendedBy && { extendedBy: extras.extendedBy }),
        ...(extras.reasons && extras.reasons.length > 0 && { lifecycleViolations: extras.reasons }),
        ...(extras.proposalsAgainst && { proposalsAgainst: extras.proposalsAgainst }),
      }),
      null,
      2,
    );
  }
  const lines: string[] = [
    `# Ruling ${escapeMarkdownInline(ruling.id)}${lifecycle ? ` [${displayStateOf(lifecycle, extras.ending ?? null)}]` : ""}`,
    "",
    `Attribution: ${ruling.attribution} | Recorded by: ${ruling.recordedBy.client}/${ruling.recordedBy.id} | Date: ${ruling.date}`,
  ];
  if (ruling.scopeTags.length > 0) {
    lines.push(`Scope: ${ruling.scopeTags.map((t) => escapeMarkdownInline(t)).join(", ")}`);
  }
  if (ruling.supersedes) {
    lines.push(`Supersedes: ${escapeMarkdownInline(ruling.supersedes)}`);
  }
  if (lifecycle === "proposed" || lifecycle === "withdrawn") {
    if (ruling.proposesToSupersede) lines.push(`Proposes to supersede: ${escapeMarkdownInline(ruling.proposesToSupersede)}`);
    if ((ruling.proposedFor ?? []).length > 0) lines.push(`Proposed for: ${(ruling.proposedFor ?? []).map(escapeMarkdownInline).join(", ")}`);
  }
  if ((ruling.extends ?? []).length > 0) lines.push(`Extends: ${(ruling.extends ?? []).map(escapeMarkdownInline).join(", ")}`);
  if (extras.extendedBy && extras.extendedBy.length > 0) lines.push(`Extended by: ${extras.extendedBy.map(escapeMarkdownInline).join(", ")}`);
  if (ruling.unrelatedTo !== undefined) lines.push(`Declared unrelated to: ${ruling.unrelatedTo.length > 0 ? ruling.unrelatedTo.map(escapeMarkdownInline).join(", ") : "(no overlapping rulings were visible)"}`);
  if (ruling.expiresOn !== undefined) lines.push(`Expires on: ${ruling.expiresOn}`);
  if (ruling.expiresWhen !== undefined) lines.push(`Expires when: ${escapeMarkdownInline(ruling.expiresWhen)}`);
  if (revision !== undefined) lines.push(`Revision: ${revision}`);
  lines.push("", "## Text", "", fencedBlock(ruling.text));
  lines.push("", rulingAttributionCaveat(ruling.recordedBy));
  if (lifecycle === "proposed") {
    lines.push("", "This is a PROPOSAL. It is not policy and binds nothing until `storybloq ruling accept` records who accepted it.");
  } else if (lifecycle === "withdrawn") {
    lines.push("", `Withdrawn${ruling.withdrawal?.reason ? `: ${escapeMarkdownInline(ruling.withdrawal.reason)}` : ""}. It binds nothing.`);
  } else if (lifecycle === "quarantined" || lifecycle === "conflicted") {
    lines.push("", `QUARANTINED (${lifecycle}): this record claims a state its evidence does not support. It binds nothing and its edges are not trusted.`);
    for (const reason of extras.reasons ?? []) lines.push(`- ${reason.code}: ${escapeMarkdownInline(reason.detail)}`);
  }
  if (extras.ending) {
    const ended = extras.ending;
    lines.push(
      "",
      lifecycle === "superseded"
        ? `Ending information: ${escapeMarkdownInline(endingText(ended))}.`
        : `ENDED: ${escapeMarkdownInline(endingText(ended))}. It no longer binds.${
            ended.source === "date" ? " Record it with `storybloq ruling expire " + ruling.id + " --reason ...`." : ""
          }`,
    );
  }
  if (ruling.acceptance && lifecycle !== undefined && lifecycle !== "quarantined" && lifecycle !== "conflicted") {
    lines.push("", `Accepted: ${ruling.acceptance.attribution} (claimed), recorded by ${ruling.acceptance.recordedBy.client}/${ruling.acceptance.recordedBy.id} on ${ruling.acceptance.date}`);
  }
  // Narrative, like revision, belongs to the lifecycle-aware `get` surface: a
  // caller passing no extras renders exactly as 1.15 did, narrative or not.
  const narrative = lifecycle !== undefined ? ruling.narrative : undefined;
  if (narrative && Object.values(narrative).some((v) => typeof v === "string" && v.length > 0)) {
    lines.push("", `## Narrative (recorded by ${ruling.recordedBy.client}/${ruling.recordedBy.id}, commentary, not the decision)`, "");
    for (const key of ["context", "alternatives", "consequences", "reconsiderWhen"] as const) {
      const v = narrative[key];
      if (typeof v === "string" && v.length > 0) lines.push(`- ${key}: ${escapeMarkdownInline(v)}`);
    }
  }
  if (extras.proposalsAgainst && extras.proposalsAgainst.length > 0) {
    lines.push("", `${extras.proposalsAgainst.length} proposal(s) against this ruling (not binding): ${extras.proposalsAgainst.map(escapeMarkdownInline).join(", ")}`);
  }
  if (rendered) {
    if (rendered.status === "resolved") {
      lines.push(
        "",
        rendered.stale ? `Status: superseded by ${rendered.current!.id}` : "Status: current",
      );
    } else {
      lines.push("", `Status: ${rendered.warning ?? rendered.status}`);
    }
  }
  return lines.join("\n");
}

export function formatRulingList(
  rulings: readonly Ruling[],
  format: OutputFormat,
  lifecycleById?: ReadonlyMap<string, RulingLifecycle>,
  endingById?: ReadonlyMap<string, EndingView>,
): string {
  if (format === "json") {
    // Codex round-2 finding 2: attribution is a CLAIM (see
    // rulingAttributionCaveat's binding constraint) and must render
    // unconditionally everywhere a ruling's attribution is shown, including
    // the list surface -- not only single-ruling get/create/supersede.
    return JSON.stringify(
      successEnvelope(rulings.map((r) => ({
        ...r,
        attributionCaveat: rulingAttributionCaveat(r.recordedBy),
        ...(lifecycleById?.has(r.id) && { lifecycle: lifecycleById.get(r.id) }),
        ...(lifecycleById?.has(r.id) && endingById && { displayState: displayStateOf(lifecycleById.get(r.id)!, endingById.get(r.id) ?? null) }),
        ...(endingById?.has(r.id) && { endingView: endingById.get(r.id) }),
      }))),
      null,
      2,
    );
  }
  if (rulings.length === 0) return "No rulings found.";
  return rulings
    .map((r) => {
      const preview = r.text.length > 80 ? `${r.text.slice(0, 80)}...` : r.text;
      const lc = lifecycleById?.get(r.id);
      const ending = endingById?.get(r.id) ?? null;
      const shown = lc ? displayStateOf(lc, ending) : undefined;
      return [
        `- ${escapeMarkdownInline(r.id)}${shown ? ` [${shown}]` : ""} [${r.attribution}] (${r.date}): "${escapeMarkdownInline(preview)}"`,
        ...(ending && shown !== lc ? [`  ${escapeMarkdownInline(endingText(ending))}${ending.source === "date" ? `; record it: storybloq ruling expire ${r.id} --reason ...` : ""}`] : []),
        `  ${rulingAttributionCaveat(r.recordedBy)}`,
      ].join("\n");
    })
    .join("\n");
}

// --- T-522 lifecycle write results ---

export function formatRulingProposeResult(ruling: Ruling, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope({ ...ruling, revision: payloadDigest(ruling), attributionCaveat: rulingAttributionCaveat(ruling.recordedBy) }),
      null,
      2,
    );
  }
  return [
    `Proposed ruling ${ruling.id} (revision ${payloadDigest(ruling)}).`,
    `A proposal binds nothing. Accept it with \`storybloq ruling accept ${ruling.id} --revision <revision> --attribution <a> --date <d>\`.`,
  ].join("\n");
}

export function formatRulingAcceptResult(ruling: Ruling, noop: boolean, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope({ ...ruling, noop, revision: payloadDigest(ruling), attributionCaveat: rulingAttributionCaveat(ruling.recordedBy) }),
      null,
      2,
    );
  }
  const edge = ruling.supersedes ? ` It supersedes ${ruling.supersedes}.` : "";
  return noop
    ? `Ruling ${ruling.id} was already accepted at this revision (no-op).`
    : `Accepted ruling ${ruling.id}.${edge} Acceptance records a CLAIM of who ruled; the revision proves what was accepted.`;
}

export function formatRulingWithdrawResult(ruling: Ruling, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope({ ...ruling, attributionCaveat: rulingAttributionCaveat(ruling.recordedBy) }),
      null,
      2,
    );
  }
  return `Withdrew proposal ${ruling.id}.`;
}

/** T-567: the result of `ruling complete` / `ruling expire`. */
export function formatRulingEndingResult(ruling: Ruling, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope({ ...ruling, attributionCaveat: rulingAttributionCaveat(ruling.recordedBy) }),
      null,
      2,
    );
  }
  const e = ruling.ending!;
  return `Recorded ${ruling.id} as ${e.kind} on ${e.date} (${e.reason}). It no longer binds; citations of it read as ended.`;
}

/** T-522 plan section 7: how many proposals a review packet names, and the share of the round budget the block may spend. */
export const PROPOSALS_MAX = 5;
export const PROPOSALS_TEXT_BUDGET_FRACTION = 0.05;
const PROPOSALS_BLOCK_HEADER = "\n\n## Proposed, not binding\n\nThese are PROPOSALS against this item or its rulings. None is policy; none is enforced by this review.\n\n";

export interface BoundedProposals {
  readonly text: string;
  /** Proposal ids the packet could not name within its bounds. */
  readonly omittedIds: readonly string[];
}

/**
 * The "Proposed, not binding" block of a review packet. Bounded on TWO axes:
 * at most `PROPOSALS_MAX` entries, and a total text budget the caller derives
 * from the round budget, measured on the COMPLETE returned block (header,
 * separators and escaped entry lines), so the text never exceeds the budget.
 * A proposal's text is shown whole (escaped inline, as the Cited Rulings block
 * shows a citation) or not at all: never sliced, because a cut sentence can
 * read as a different proposal. No narrative, ever: a reviewer who wants
 * either reads the record with ruling_get. Nothing here is a citation and the
 * block says so.
 */
export function formatProposalsSectionBounded(
  proposals: readonly Ruling[],
  textBudget: number,
): BoundedProposals {
  if (proposals.length === 0) return { text: "", omittedIds: [] };
  const lines: string[] = [];
  const omittedIds: string[] = [];
  let spent = PROPOSALS_BLOCK_HEADER.length;
  for (const p of proposals) {
    if (lines.length >= PROPOSALS_MAX) {
      omittedIds.push(p.id);
      continue;
    }
    const target = p.proposesToSupersede ? ` (proposes to supersede ${escapeMarkdownInline(p.proposesToSupersede)})` : "";
    const line = `- **${escapeMarkdownInline(p.id)}**${target}: "${escapeMarkdownInline(p.text)}"`;
    const separator = lines.length === 0 ? 0 : 1;
    if (spent + separator + line.length > textBudget) {
      omittedIds.push(p.id);
      continue;
    }
    spent += separator + line.length;
    lines.push(line);
  }
  if (lines.length === 0) return { text: "", omittedIds };
  return { text: `${PROPOSALS_BLOCK_HEADER}${lines.join("\n")}`, omittedIds };
}

export function formatRulingCreateResult(ruling: Ruling, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope({ ...ruling, attributionCaveat: rulingAttributionCaveat(ruling.recordedBy) }),
      null,
      2,
    );
  }
  return `Created ruling ${ruling.id}.`;
}

export function formatRulingSupersedeResult(ruling: Ruling, noop: boolean, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(
      successEnvelope({ ...ruling, noop, attributionCaveat: rulingAttributionCaveat(ruling.recordedBy) }),
      null,
      2,
    );
  }
  return noop
    ? `Ruling ${ruling.id} already supersedes ${ruling.supersedes} (no-op).`
    : `Ruling ${ruling.id} now supersedes ${ruling.supersedes}.`;
}

/**
 * T-477 section 4.3: `storybloq landings` is the CLI-only surface for the
 * full feed -- no MCP tool, no `storybloq_status` field (plan 4.3's explicit
 * non-goal). JSON is the same versioned envelope every other read command
 * uses; `landings-unavailable` renders as a `formatError`-style envelope,
 * translated at the CLI layer -- the library itself never throws for it.
 */
export function formatLandings(result: LandingsResult, format: OutputFormat): string {
  if (result.status === "landings-unavailable") {
    return format === "json"
      ? JSON.stringify(errorEnvelope("io_error", result.reason), null, 2)
      : `Error [io_error]: ${escapeMarkdownInline(result.reason)}`;
  }
  if (format === "json") {
    return JSON.stringify(successEnvelope(result), null, 2);
  }
  if (result.landings.length === 0) return "No landings found.";
  const lines: string[] = [];
  for (const landing of result.landings) {
    const shortSha = landing.sha.slice(0, 12);
    lines.push(`### ${shortSha} -- ${escapeMarkdownInline(landing.subject)}`);
    lines.push(`  authored: ${landing.authoredAt} | summary: ${landing.summary}`);
    if (landing.refs.length === 0) {
      lines.push("  refs: (none)");
    } else {
      for (const ref of landing.refs) {
        const cov = ref.coverage;
        const evidenceNote = cov.reviewEvidence === "present" ? ", evidence present" : cov.reviewEvidence === "absent" ? ", evidence absent" : "";
        const multi = cov.multipleMatches ? ", multiple matches" : "";
        const crossConfirmed = ref.crossConfirmed ? ", cross-confirmed" : "";
        lines.push(
          `  - ${escapeMarkdownInline(ref.ref)} (${ref.source}${crossConfirmed}): ${cov.gateAckCoverage}${evidenceNote}${multi}`,
        );
      }
    }
    if (landing.unresolvedTokens.length > 0) {
      lines.push(`  unresolved tokens: ${landing.unresolvedTokens.map((t) => escapeMarkdownInline(t)).join(", ")}`);
    }
    lines.push("");
  }
  if (result.unresolvedResolutionShas.length > 0) {
    lines.push("### Unresolved resolution-field shas");
    for (const u of result.unresolvedResolutionShas) {
      lines.push(`  - ${escapeMarkdownInline(u.issueRef)}: ${escapeMarkdownInline(u.token)} (${u.reason})`);
    }
    lines.push("");
  }
  if (result.unattributedGateAckWarnings.length > 0) {
    lines.push("### Unattributed gate-ack warnings (force every ticket-shaped ref to \"unknown\" this run)");
    for (const w of result.unattributedGateAckWarnings) {
      lines.push(`  - ${escapeMarkdownInline(w)}`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

function formatGateAckPin(ack: GateAck): string {
  return ack.pin.kind === "plan-hash"
    ? `plan-hash:${sanitizeDisplayText(ack.pin.sha256).slice(0, 12)}...`
    : `tree-digest:${sanitizeDisplayText(ack.pin.treeId).slice(0, 12)}... (parent ${sanitizeDisplayText(ack.pin.parentSha).slice(0, 12)}...)`;
}

export function formatGateAck(ack: GateAck, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(ack), null, 2);
  }
  const contestedBadge = ack.contested ? " [CONTESTED]" : "";
  const lines: string[] = [
    `# Gate-ack ${escapeMarkdownInline(sanitizeDisplayText(ack.id))}${contestedBadge}`,
    "",
    `Arrangement: ${escapeMarkdownInline(sanitizeDisplayText(ack.arrangementId))} | Gate: ${escapeMarkdownInline(sanitizeDisplayText(ack.gateName))} | Acked by: ${escapeMarkdownInline(sanitizeDisplayText(ack.ackRole))}`,
    `Ticket: ${escapeMarkdownInline(sanitizeDisplayText(ack.ticketRef))}`,
    `Pin: ${formatGateAckPin(ack)}`,
    `Decided: ${escapeMarkdownInline(sanitizeDisplayText(ack.decidedAt ?? "unknown"))}`,
    `Review trail: ${ack.reviewTrail.present ? `${escapeMarkdownInline(sanitizeDisplayText(ack.reviewTrail.verdict ?? "present"))}${ack.reviewTrail.rounds !== undefined ? ` (${ack.reviewTrail.rounds} rounds)` : ""}` : "none (acked on inspection)"}`,
  ];
  if (ack.deltas) lines.push("", "## Deltas", "", sanitizeDisplayText(ack.deltas, MAX_PROSE_LENGTH));
  if (ack.contested) lines.push("", `Contested: ${escapeMarkdownInline(sanitizeDisplayText(ack.contestedReason ?? ""))}`);
  return lines.join("\n");
}

export function formatGateAckList(acks: readonly GateAck[], format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(acks), null, 2);
  }
  if (acks.length === 0) return "No gate-acks found.";
  return acks
    .map((a) => {
      const contestedBadge = a.contested ? " [CONTESTED]" : "";
      return `- ${escapeMarkdownInline(sanitizeDisplayText(a.id))}${contestedBadge} -- ${escapeMarkdownInline(sanitizeDisplayText(a.gateName))} on ${escapeMarkdownInline(sanitizeDisplayText(a.ticketRef))} (${escapeMarkdownInline(sanitizeDisplayText(a.ackRole))})`;
    })
    .join("\n");
}

export function formatGateAckCreateResult(ack: GateAck, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(ack), null, 2);
  }
  return `Created gate-ack ${escapeMarkdownInline(sanitizeDisplayText(ack.id))} (${escapeMarkdownInline(sanitizeDisplayText(ack.gateName))} on ${escapeMarkdownInline(sanitizeDisplayText(ack.ticketRef))}).`;
}

export function formatGateAckContestResult(ack: GateAck, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(ack), null, 2);
  }
  return `Gate-ack ${escapeMarkdownInline(sanitizeDisplayText(ack.id))} marked contested: ${escapeMarkdownInline(sanitizeDisplayText(ack.contestedReason ?? ""))}`;
}

// --- Earmark formatters (T-475) ---

function formatEarmarkLine(earmark: Earmark): string {
  const holder =
    earmark.stage === "assigned"
      ? `assigned to session ${escapeMarkdownInline(sanitizeDisplayText(earmark.holderSession))}`
      : `reserved for role ${escapeMarkdownInline(sanitizeDisplayText(earmark.holderRole))}`;
  return (
    `${holder} (role ${escapeMarkdownInline(sanitizeDisplayText(earmark.holderRole))}), ` +
    `reserved by ${escapeMarkdownInline(sanitizeDisplayText(earmark.reservedBy.client))}:${escapeMarkdownInline(sanitizeDisplayText(earmark.reservedBy.id))}, ` +
    `arrangement ${escapeMarkdownInline(sanitizeDisplayText(earmark.arrangementId))}, since ${escapeMarkdownInline(sanitizeDisplayText(earmark.since))}`
  );
}

/**
 * ISS-1191: the earmark's authorizing arrangement carries a hard 64 KiB
 * cap, so its capacity is reported here too -- the pen reads this surface
 * far more often than `arrangement get`. `capacity` is null (with a reason)
 * whenever the arrangement cannot be resolved in the root being read, which
 * is the normal case for a federated node read: never a fabricated number.
 */
export function formatEarmarkGetResult(
  ref: string,
  earmark: Earmark | null,
  format: OutputFormat,
  capacity?: { capacity: ArrangementCapacity | null; reason?: string },
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope({ ref, earmark, ...(capacity && { capacity: capacity.capacity, ...(capacity.reason !== undefined && { capacityReason: capacity.reason }) }) }), null, 2);
  }
  if (!earmark) return `${escapeMarkdownInline(sanitizeDisplayText(ref))} has no earmark.`;
  const lines = [`Earmark on ${escapeMarkdownInline(sanitizeDisplayText(ref))}: ${formatEarmarkLine(earmark)}`];
  if (capacity?.capacity) {
    const c = capacity.capacity;
    lines.push(`Arrangement capacity: ${c.bytes} of ${c.max} bytes (${c.pct}%); checkpoint ${c.checkpointBytes}`);
  } else if (capacity?.reason) {
    lines.push(`Arrangement capacity: unavailable (${escapeMarkdownInline(sanitizeDisplayText(capacity.reason))})`);
  }
  return lines.join("\n");
}

export function formatEarmarkActionResult(
  action: "reserved" | "assigned" | "released",
  ref: string,
  earmark: Earmark | null,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope({ ref, action, earmark }), null, 2);
  }
  const target = escapeMarkdownInline(sanitizeDisplayText(ref));
  if (action === "released") return `Released earmark on ${target}.`;
  return `${action === "reserved" ? "Reserved" : "Assigned"} ${target}: ${formatEarmarkLine(earmark!)}`;
}

// --- Lesson formatters ---

export function formatLesson(
  lesson: Lesson,
  format: OutputFormat,
  state?: ProjectState,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(lesson), null, 2);
  }

  const statusBadge = lesson.status !== "active" ? ` (${lesson.status})` : "";
  const lines: string[] = [
    `# ${escapeMarkdownInline(lesson.title)}${statusBadge}`,
    "",
    `Status: ${lesson.status} | Source: ${lesson.source} | Reinforcements: ${lesson.reinforcements}`,
  ];
  if (lesson.tags.length > 0) {
    lines.push(`Tags: ${lesson.tags.join(", ")}`);
  }
  lines.push(`Created: ${lesson.createdDate} | Updated: ${lesson.updatedDate} | Last validated: ${lesson.lastValidated}`);
  if (lesson.supersedes) {
    lines.push(`Supersedes: ${state ? resolveLessonRefDisplay(lesson.supersedes, state) : lesson.supersedes}`);
  }
  lines.push("", "## Content", "", lesson.content);
  if (lesson.context) {
    lines.push("", "## Context", "", lesson.context);
  }
  return lines.join("\n");
}

export function formatLessonList(
  lessons: readonly Lesson[],
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(lessons), null, 2);
  }
  if (lessons.length === 0) return "No lessons found.";
  const lines: string[] = [];
  for (const l of lessons) {
    const status = l.status === "active" ? "[ ]" : "[x]";
    const reinforced = l.reinforcements > 0 ? ` (×${l.reinforcements})` : "";
    const tagInfo = l.tags.length > 0 ? ` [${l.tags.join(", ")}]` : "";
    lines.push(`${status} ${displayIdOf(l)}: ${escapeMarkdownInline(l.title)}${reinforced}${tagInfo}`);
  }
  return lines.join("\n");
}

export function formatLessonDigest(
  digest: string,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope({ digest }), null, 2);
  }
  if (!digest) return "No active lessons.";
  return digest;
}

export function formatLessonCreateResult(
  lesson: Lesson,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(lesson), null, 2);
  }
  return `Created lesson ${displayIdOf(lesson)}: ${lesson.title}`;
}

export function formatLessonUpdateResult(
  lesson: Lesson,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(lesson), null, 2);
  }
  return `Updated lesson ${displayIdOf(lesson)}: ${lesson.title}`;
}

export function formatLessonReinforceResult(
  lesson: Lesson,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(lesson), null, 2);
  }
  return `Reinforced lesson ${displayIdOf(lesson)}: ${lesson.title} (×${lesson.reinforcements})`;
}

export function formatLessonDeleteResult(
  id: string,
  format: OutputFormat,
  alreadyDeleted = false,
): string {
  // ISS-757: team-mode re-delete of a tombstoned lesson is a silent success
  // (exit 0) that preserves the existing tombstone; surface it distinctly.
  if (format === "json") {
    return JSON.stringify(
      successEnvelope({ id, deleted: true, ...(alreadyDeleted ? { alreadyDeleted: true } : {}) }),
      null,
      2,
    );
  }
  if (alreadyDeleted) {
    return `Lesson ${id} is already deleted; existing tombstone preserved.`;
  }
  return `Deleted lesson ${id}.`;
}

export function formatError(
  code: ErrorCode,
  message: string,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(errorEnvelope(code, message), null, 2);
  }
  return `Error [${code}]: ${escapeMarkdownInline(message)}`;
}

export function formatInitResult(
  result: { root: string; created: readonly string[]; warnings: readonly string[] },
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(result), null, 2);
  }
  const lines = [`Initialized .story/ at ${escapeMarkdownInline(result.root)}`, "", ...result.created.map((f) => `  ${f}`)];
  if (result.warnings.length > 0) {
    lines.push("", `Warning: ${result.warnings.length} corrupt file(s) found. Run \`storybloq validate\` to inspect.`);
  }
  // T-487: REVIEW.md is deliberately NOT written here. A review contract nobody
  // agreed to is worse than none, so the setup flow proposes it and the user
  // edits or rejects it before it lands. Say so, or its absence reads as a bug.
  lines.push("", "Note: REVIEW.md (the review contract) is not created here. Run the storybloq skill and it proposes one you can edit before it lands.");
  lines.push("", "Tip: Run `storybloq setup --client all` to install the Storybloq skill, MCP, and hooks.");
  return lines.join("\n");
}

export function formatHandoverList(
  filenames: readonly string[],
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(filenames), null, 2);
  }
  if (filenames.length === 0) return "No handovers found.";
  return filenames.join("\n");
}

export function formatHandoverContent(
  filename: string,
  content: string,
  format: OutputFormat,
  /** ISS-1499 slice B: added as a key of this envelope's `data` (the last envelope of a raw read). JSON only. */
  lines?: HandoverLinesAddition,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope({ filename, content, ...(lines ? { lines } : {}) }), null, 2);
  }
  // MD mode: raw content as-is (it's already markdown)
  return content;
}

/** ISS-1499 slice B: a raw read whose default selection is empty. */
export function formatHandoverEmptyDefault(lines: HandoverLinesAddition, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope({ filename: null, content: null, lines }), null, 2);
  }
  return formatHandoverLinesMd(lines);
}

/** ISS-1499 slice B: the pointer line and the label of the recent-activity block. */
export const OTHER_LINES_POINTER = "Other lines were written recently: `storybloq handover lines`";
export const OTHER_LINES_LABEL = "Recent activity on other lines (bounded scan; the exact view is `storybloq handover lines`)";

function otherLinesMd(o: OtherLines): string[] {
  const out = [OTHER_LINES_POINTER, OTHER_LINES_LABEL];
  for (const r of o.recent) {
    const attrs = `role=${r.role ?? "-"} by=${r.by ?? "-"}`;
    if (r.entry) out.push(`### ${r.file} (${attrs})`, formatHandoverBriefEntryMd(r.entry));
    else out.push(`- ${r.file} ${attrs}`);
  }
  if (o.more) out.push("and more");
  return out;
}

/** ISS-1499 slice B: the `lines` addition as the last Markdown part of a reader result. */
export function formatHandoverLinesMd(lines: HandoverLinesAddition): string {
  return [...lines.notices, ...(lines.otherLines ? otherLinesMd(lines.otherLines) : [])].join("\n");
}

/**
 * ISS-1499 slice B: the bytes `otherLines` adds to a reader result in
 * `format`, next to `notices`: key, value, separators and indentation in
 * JSON (and the `lines` key itself when there is no notice); the section
 * and its leading separator in Markdown. Rendered by the output's own code.
 */
export function otherLinesBytes(otherLines: OtherLines, notices: readonly string[], format: OutputFormat): number {
  const bytes = (s: string): number => Buffer.byteLength(s, "utf-8");
  if (format === "json") {
    const without = notices.length > 0 ? { lines: { notices } } : {};
    const withIt = { lines: { notices, otherLines } };
    return bytes(JSON.stringify(successEnvelope(withIt), null, 2)) - bytes(JSON.stringify(successEnvelope(without), null, 2));
  }
  const withIt = formatHandoverLinesMd({ notices, otherLines });
  const without = notices.length > 0 ? formatHandoverLinesMd({ notices }) : "";
  return bytes(withIt) - bytes(without) + (notices.length > 0 ? 0 : 2);
}

export function formatHandoverTemplate(content: string, format: OutputFormat): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope({ content }), null, 2);
  }
  return content;
}

function formatRecordLine(record: SectionRecord): string {
  const idPart = record.id ? `**${record.id}**` : `*(${record.kind})*`;
  const rationalePart = record.rationale === "unknown" ? "" : ` -- ${record.rationale}`;
  return `- ${idPart} ${record.label}${rationalePart}`;
}

function formatHandoverBriefEntryMd(entry: HandoverBriefEntry): string {
  const lines: string[] = [`## ${entry.filename}`];
  if (entry.form === "raw") {
    lines.push("", entry.body);
    return lines.join("\n");
  }
  if (entry.form === "index-only") {
    lines.push(
      "",
      `(${entry.index.omittedCount} item(s) omitted; ids: ${entry.index.ids.join(", ") || "none"})`,
    );
    return lines.join("\n");
  }
  if (entry.records.length === 0) {
    lines.push("", "(no continuation, blocked, owner-gated, or carried items)");
  }
  for (const record of entry.records) {
    lines.push(formatRecordLine(record));
  }
  if (entry.index) {
    lines.push(
      `(${entry.index.omittedCount} more omitted; ids: ${entry.index.ids.join(", ") || "none"})`,
    );
  }
  return lines.join("\n");
}

function formatTrajectoryMd(trajectory: readonly TrajectoryEntry[]): string {
  if (trajectory.length === 0) return "";
  const lines = ["## Trajectory"];
  for (const entry of trajectory) {
    // ISS-1219: occurrenceCount counts only continuation/blocked/owner-gated/
    // carried mentions while latest takes any mention, so a shipped-only id
    // has count 0 beside a named latest. Say that plainly instead of the
    // single-sentence form, which read as a contradiction.
    if (entry.occurrenceCount === 0) {
      lines.push(`- ${entry.id}: no open mention; last named as ${entry.latestDisposition} in ${entry.latest}`);
      continue;
    }
    lines.push(
      `- ${entry.id}: seen in ${entry.occurrenceCount} handover(s), latest ${entry.latest} (${entry.latestDisposition})`,
    );
  }
  return lines.join("\n");
}

/**
 * T-320 commit 2: renders `handover_latest`'s brief/priming result. JSON
 * mode is the exact `{handovers, trajectory, skippedHandovers,
 * missingHandovers}` shape from `buildHandoverBrief`, wrapped in the
 * standard success envelope. MD mode groups each handover's records under
 * its filename, falling back to the raw body for an entry priming kept
 * unstructured, and appends a trajectory section when non-empty.
 */
export function formatHandoverBrief(
  result: HandoverBriefResult,
  format: OutputFormat,
  /** ISS-1499 slice B: a key of the result in JSON, the last section in Markdown. */
  lines?: HandoverLinesAddition,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(lines ? { ...result, lines } : result), null, 2);
  }
  const sections = result.handovers.map(formatHandoverBriefEntryMd);
  const trajectorySection = formatTrajectoryMd(result.trajectory);
  if (trajectorySection) sections.push(trajectorySection);
  if (result.skippedHandovers > 0) {
    sections.push(`(${result.skippedHandovers} handover(s) skipped: filename too long)`);
  }
  if (result.missingHandovers > 0) {
    sections.push(`(${result.missingHandovers} handover(s) skipped: no longer on disk)`);
  }
  if (lines) sections.push(formatHandoverLinesMd(lines));
  return sections.join("\n\n");
}

/**
 * ISS-1428: what the stamp achieved, read under its own lock from the record
 * it was written into. `covers` is `eraCovered` on that record; `asked` says a
 * band notice was delivered in this era before the stamp landed.
 */
export interface HandoverStampReply {
  readonly covers: boolean;
  readonly asked: boolean;
  readonly pastCompact: boolean;
  readonly tokens: number | null;
  readonly point: number | null;
}

const enUS = (v: number) => Math.round(v).toLocaleString("en-US");

/** ISS-1428 section 8: the stamp sentence of the handover reply. */
export function formatHandoverStampedLine(r: HandoverStampReply | null): string {
  const known = r !== null && r.tokens !== null && r.point !== null;
  const writtenOn = known && r.asked
    ? ` Written on the context-pressure notice (${enUS(r.tokens!)} of about ${enUS(r.point!)} tokens in use, ${Math.round((r.tokens! / r.point!) * 100)}%).`
    : "";
  if (r !== null && r.covers && r.pastCompact) return `Handover recorded.${writtenOn} Auto-compaction is close and expected: keep working through it.`;
  if (r !== null && r.covers) return `Handover recorded: it covers this compaction and the notice will not ask again before it.${writtenOn} Keep working in this same turn; do not stop, defer the next step, or ask the user whether to continue.`;
  if (known) return `Handover recorded. It was written well before the compaction point (${enUS(r.tokens!)} of about ${enUS(r.point!)} tokens in use), so the notice may still ask for one nearer to it. Keep working in this same turn.`;
  // ISS-1541: a count without a point: no forecast stands, or none was judged by today's rules yet.
  if (r !== null && r.tokens !== null) return `Handover recorded. It was written at ${enUS(r.tokens)} tokens in use, and where auto-compaction is expected is not known, so the notice may still ask for one. Keep working in this same turn.`;
  return "Handover recorded. The context size was not known when it was written, so the notice may still ask for one near the compaction point. Keep working in this same turn.";
}

/**
 * ISS-1263: a binding failure on a server that is ALSO stale. The staleness
 * is a coincident condition, never the cause: the stamp path never consults
 * it, and a restart loads the new build without binding the caller (the
 * field reports reproduced the skip on a freshly started server). Printed
 * only where staleness was positively established, in place of the line below.
 */
export const HANDOVER_STAMP_STALE_NOTE =
  "Also: the server binary is stale; a restart loads the new build but does not fix the binding.";

/**
 * A binding failure without positive staleness: what is known, and no remedy
 * (ISS-1263: the old "restart the client" advice was wrong for a live pen).
 */
export const HANDOVER_STAMP_UNBOUND_LINE =
  "The caller could not be bound to a live presence record.";

/**
 * ISS-1214: why an attempted stamp did not land. `reason` is display text;
 * `kind` is what may be concluded from it, decided by the stamp path that
 * knows -- this formatter never re-derives cause from message text.
 */
export interface HandoverStampFailure {
  readonly reason: string;
  readonly kind: "binding" | "outcome" | "refused" | "error";
}

/**
 * ISS-1214: the line a reply carries when a stamp was attempted and did not
 * land. Before this, `handover_create` returned exactly "Created handover:
 * <file>" on every failure path, so an agent read the reply as success while
 * `handoverWrittenAt` stayed null and the prompt hook re-fired the imperative
 * with no visible cause.
 *
 * `serverStale` must come from a POSITIVE staleness check (the caller's own
 * `describeBinaryStaleness`), never from the shape of the reason: the hint is
 * a causal claim, and a false one sends a reader to restart a client that was
 * never the problem.
 */
export function formatHandoverStampFailure(failure: HandoverStampFailure, serverStale = false): string {
  // ISS-1428: the reply never promises another notice. Each band's notice is
  // shown once per compaction whether or not a stamp lands.
  const base = `Handover stamp did not land (${failure.reason}). Each band's notice is shown at most once per compaction; the handover is on disk.`;
  // Only a binding failure is about the caller's link to a record at all; an
  // outcome, a refusal and a thrown error each have their own causes, and a
  // restart addresses none of them.
  if (failure.kind !== "binding") return base;
  return `${base} ${serverStale ? HANDOVER_STAMP_STALE_NOTE : HANDOVER_STAMP_UNBOUND_LINE}`;
}

/**
 * ISS-1185: `stampedRoot`/`mcpRoot` report the actually-stamped root only
 * when it diverges from the MCP server's own root (the common single-root
 * case stays exactly as before, no added noise).
 */
export function formatHandoverCreateResult(
  filename: string,
  format: OutputFormat,
  stamped = false,
  stampedRoot: string | null = null,
  mcpRoot: string | null = null,
  /** ISS-1428: what the landed stamp achieved; null when unknown. */
  stampReply: HandoverStampReply | null = null,
  /**
   * ISS-1214: why an attempted stamp did not land. Null when it landed, when
   * none was attempted, and when the skip was a precondition this surface
   * cannot act on (session intel off, a non-Claude client on the CLI).
   */
  stampFailure: HandoverStampFailure | null = null,
  /**
   * ISS-1214: whether the running server was POSITIVELY established as older
   * than the on-disk build. Only the MCP surface can answer this; a caller
   * that cannot must leave it false rather than infer it.
   */
  serverStale = false,
  /** ISS-1263: how the landed stamp was bound; reported in JSON only. */
  stampBinding: "bound" | "unbound-era" = "bound",
  /** ISS-1499: present only when there was lineage input; null keeps the reply byte identical. */
  lineage: CreateLineageResult | null = null,
): string {
  const diverged = stamped && stampedRoot !== null && mcpRoot !== null && stampedRoot !== mcpRoot;
  const failure = stamped ? null : stampFailure;
  if (format === "json") {
    const data: Record<string, unknown> = stamped ? { filename, tokenPressureStamped: true } : { filename };
    if (stamped && stampBinding === "unbound-era") data.tokenPressureStampBinding = "unbound-era";
    if (diverged) data.tokenPressureStampedRoot = stampedRoot;
    if (failure !== null) data.tokenPressureStampReason = failure.reason;
    if (lineage !== null) data.lineage = lineage;
    return JSON.stringify(successEnvelope(data), null, 2);
  }
  const block = lineage === null ? "" : `\n\n${formatCreateLineageBlock(lineage)}`;
  if (!stamped) {
    const base = `Created handover: ${filename}`;
    return (failure === null ? base : `${base}\n\n${formatHandoverStampFailure(failure, serverStale)}`) + block;
  }
  const note = diverged ? ` (stamped under a different root: ${stampedRoot})` : "";
  const line = formatHandoverStampedLine(stampReply);
  return `Created handover: ${filename}\n\n${line}${note}${block}`;
}

const ABSORB_DROP_TEXT: Record<string, string> = {
  not_found: "it is not in this checkout",
  not_a_tip: "it is not the end of a line",
  is_parent: "it is the parent",
  invalid: "the value is not a valid handover file name",
  scan_incomplete: "some handover files could not be read",
};
const ATTRIBUTE_DROP_TEXT: Record<string, string> = {
  invalid: "the value is not allowed",
  unknown: "unknown attribute",
  duplicate: "the attribute was repeated",
  count_limit: "more than 8 absorbs",
  size: "the line would be over 1,024 bytes",
};

function lineageWarningLine(w: LineageWarning, linked: boolean): string {
  const t = w.target === null ? null : escapeMarkdownInline(w.target);
  switch (w.code) {
    case "new_line_ignored": return "Ignored --new-line: --continues was given.";
    case "modifier_ignored":
      // A linked write ignores a flag only when it was given again later (clarification 9).
      return linked || w.target !== null || w.detail === "--continues"
        ? `Ignored ${w.detail ?? "a flag"}${t === null ? "" : ` ${t}`}: given again later, the last one applies.`
        : `Ignored ${w.detail ?? "a flag"}: the handover is not linked.`;
    case "from_dropped": return `Dropped from${t === null ? "" : ` ${t}`}: from is kept only on a new line.`;
    case "content_line_discarded": return "Discarded a lineage line at the end of the content.";
    case "absorb_dropped": return `Did not absorb ${t ?? "a value"}: ${ABSORB_DROP_TEXT[w.detail ?? ""] ?? w.detail}.`;
    case "attribute_dropped": {
      const [attribute, reason] = (w.detail ?? ":").split(":");
      return `Dropped ${attribute}: ${ATTRIBUTE_DROP_TEXT[reason ?? ""] ?? reason}.`;
    }
    case "parent_not_in_checkout": return `Parent ${t} is not in this checkout.`;
    case "parent_unreadable": return `Parent ${t} could not be read.`;
    case "scan_incomplete": return `${w.detail} handover file(s) could not be read, so other children of the parent may be missing here.`;
    case "scan_failed": return "The handovers folder could not be listed, so the parent was not checked.";
    case "continues_invalid": return "Written unlinked: the continues value is not a valid handover file name.";
    case "parser_check_failed": return "Written unlinked: the lineage line would change what a reader finds in this handover.";
    case "memo_stale": return `Written unlinked, on the default line: this session's handover line could not be found (${t ?? "its tip"}: ${w.detail}). To pick a line: \`storybloq handover lines\`, then \`storybloq handover continue <file>\`.`;
    case "memo_not_written": return `This session's line was not recorded; run \`storybloq handover continue ${t ?? "<file>"}\` to stay on it.`;
    case "identity_invalid": return "Ignored the client task id (--as / clientTaskId): it is not a valid client task id, so no session line was read or recorded.";
  }
}

/** ISS-1499 plan 5.4: the reply block, one line each, in the plan's order. */
function formatCreateLineageBlock(l: CreateLineageResult): string {
  const out: string[] = [];
  const esc = escapeMarkdownInline;
  const by = (codes: readonly string[]) => l.warnings.filter((w) => codes.includes(w.code)).map((w) => lineageWarningLine(w, l.linked));
  if (l.linked) {
    const head = l.continues === null ? "Lineage: new line" : `Lineage: continues ${esc(l.continues)}`;
    const from = l.from === null ? "" : ` from ${esc(l.from)}`;
    const role = l.role === null ? "" : ` (role ${esc(l.role)})`;
    out.push(`${head}${from}${role}`);
  }
  if (l.forkChildren.length > 0 && l.continues !== null) {
    out.push(`Fork: ${esc(l.continues)} was already continued by ${l.forkChildren.map(esc).join(", ")}.`);
  }
  out.push(...by(["scan_incomplete", "scan_failed"]));
  out.push(...by(["parent_not_in_checkout", "parent_unreadable"]));
  if (l.absorbs.length > 0) out.push(`Absorbs: ${l.absorbs.map(esc).join(", ")}`);
  out.push(...by(["new_line_ignored", "modifier_ignored", "from_dropped", "content_line_discarded", "absorb_dropped", "attribute_dropped"]));
  out.push(...by(["continues_invalid", "parser_check_failed"]));
  out.push(...by(["identity_invalid", "memo_stale", "memo_not_written"]));
  if (l.omittedRecords !== undefined && l.omittedRecords.length > 0) {
    out.push("Not carried from the parent (keep, close or file):", ...l.omittedRecords.map((r) => `- ${esc(r)}`));
  }
  return out.join("\n");
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

function linesRowText(r: LinesRow): string {
  const esc = escapeMarkdownInline;
  let t = `Line: ${esc(r.tip)} (${r.date ?? "-"})`;
  if (r.role !== null) t += `, role ${esc(r.role)}`;
  if (r.by !== null) t += `, by ${esc(r.by)}`;
  t += `, ${plural(r.length, "handover")}`;
  if (r.forkedAt.length > 0) t += `, forked at ${r.forkedAt.map(esc).join(", ")}`;
  if (r.end === "broken") {
    t += r.brokenTarget === null
      ? `, ends at a broken link (${r.brokenReason})`
      : `, ends at a broken link to ${esc(r.brokenTarget)} (${r.brokenReason})`;
  }
  if (r.absorbedBy.length > 0) t += `, absorbed by ${r.absorbedBy.map(esc).join(", ")}`;
  return t;
}

/** ISS-1499 slice A: `handover lines` (plan section 6). */
export function formatHandoverLines(view: LinesView, dateOf: (name: string) => string | null, format: OutputFormat): string {
  if (format === "json") return JSON.stringify(successEnvelope(view), null, 2);
  if (!view.enumerated) return "Could not list the handovers folder, so no lines can be shown.";
  const esc = escapeMarkdownInline;
  const rows: string[] = [];
  if (!view.complete) {
    const n = view.unreadable.length;
    rows.push(`Incomplete scan: ${plural(n, "file")} could not be read, so tips, open states and lengths below may be incomplete.`);
  }
  const d = view.defaultLine;
  if (d !== null) {
    let t = `Default line: ${esc(d.head)} (${dateOf(d.head) ?? "-"}), ${plural(d.length, "handover")}`;
    if (d.provisional) t += ", provisional";
    if (d.continuedBy.length > 0) t += `, continued by ${d.continuedBy.map(esc).join(", ")}`;
    rows.push(t);
  }
  rows.push(...view.lines.map(linesRowText));
  const sections: string[] = [];
  const section = (title: string, items: readonly string[]) => {
    if (items.length > 0) sections.push([`${title}:`, ...items.map((i) => `- ${i}`)].join("\n"));
  };
  section("Forks", view.forks.map((f) => `${esc(f.parent)}: ${f.children.map(esc).join(", ")}`));
  section("Broken links", view.brokenLinks.map((b) => `${esc(b.file)} ${b.attribute}${b.target === null ? "" : ` ${esc(b.target)}`} (${b.reason})`));
  section("Loops", view.loops.map((l) => l.map(esc).join(", ")));
  section("Unreadable", view.unreadable.map((u) => `${esc(u.file)} (${u.reason})`));
  if (rows.length === 0 && sections.length === 0) return "No handovers found.";
  return [rows.join("\n"), ...sections].filter((b) => b.length > 0).join("\n\n");
}

/** ISS-1499 slice B: the `handover continue` reply (plan section 5, rule 10). */
export function formatHandoverContinue(result: ContinueResult, format: OutputFormat): string {
  if (format === "json") return JSON.stringify(successEnvelope(result), null, 2);
  const esc = escapeMarkdownInline;
  if (result.action === "default") {
    const memo = result.memo === "removed" ? "Line memo removed" : "No line memo was set";
    const head = result.head === null ? "The default line has no handover yet." : `Default head: ${esc(result.head)}.`;
    return `${memo}; this session is on the default line. ${head}`;
  }
  const label: string[] = [];
  if (result.role !== null) label.push(`role ${esc(result.role)}`);
  if (result.by !== null) label.push(`by ${esc(result.by)}`);
  const rows = [`Continuing ${esc(result.tip)}${label.length > 0 ? ` (${label.join(", ")})` : ""}, a line of ${plural(result.length, "handover")}.`];
  if (result.absorbedBy.length > 0) rows.push(`Absorbed by ${result.absorbedBy.map(esc).join(", ")}.`);
  if (result.at !== null && result.atState === "counted") rows.push(`Written at ${esc(result.at)}: ${plural(result.commitsSince ?? 0, "commit")} since.`);
  if (result.at !== null && result.atState === "not_in_clone") rows.push(`Written at ${esc(result.at)}: that commit is not in this clone.`);
  return `${rows.join("\n")}\n\n${result.pickup}`;
}

// --- Snapshot / Recap / Export ---

import type { RecapResult, SnapshotDiff } from "./snapshot.js";
import { addendaNewestFirst, readAddenda } from "./addenda.js";
import { hasPossibleDuplicates, readPossibleDuplicates } from "./possible-duplicates.js";
import { DUPLICATE_POLICY_STATUS_LINE, duplicatePolicyOf } from "./duplicate-policy.js";

/** ISS-1509 B2: open or inprogress issues an unattended filer recorded beside possible duplicates. */
export function isPossibleDuplicateListed(issue: Issue): boolean {
  return (issue.status === "open" || issue.status === "inprogress") && hasPossibleDuplicates(issue);
}
function possibleDuplicateIssueCount(state: ProjectState): number {
  // A counts-only partial state (package-root callers) carries no issue list.
  return (state.activeIssues ?? []).filter(isPossibleDuplicateListed).length;
}
/** ISS-1509 B2: status JSON fields, full and compact alike; each only when it applies. */
function duplicateStatusFields(state: ProjectState): { duplicatePolicy?: "refuse"; possibleDuplicateIssues?: number } {
  const n = possibleDuplicateIssueCount(state);
  return {
    ...(duplicatePolicyOf(state.config).policy === "refuse" ? { duplicatePolicy: "refuse" as const } : {}),
    ...(n > 0 ? { possibleDuplicateIssues: n } : {}),
  };
}
function possibleDuplicateStatusLines(state: ProjectState): string[] {
  const lines: string[] = [];
  if (duplicatePolicyOf(state.config).policy === "refuse") lines.push(DUPLICATE_POLICY_STATUS_LINE);
  const n = possibleDuplicateIssueCount(state);
  if (n > 0) lines.push(`${n} open issue${n === 1 ? "" : "s"} filed beside possible duplicates: storybloq issue list --possible-duplicates`);
  return lines;
}
/** A stored id shown on one line: control characters flattened, 64 characters at most, escaped. */
function shownStoredId(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const flat = raw.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ");
  return escapeMarkdownInline(flat.length > 64 ? `${flat.slice(0, 63)}\u2026` : flat);
}
function possibleDuplicateGetLines(issue: Issue, issues: readonly Issue[]): string[] {
  const view = readPossibleDuplicates(issue, issues);
  if (view.container === "absent") return [];
  if (view.container === "malformed") return ["Possible duplicates recorded at filing: the stored value is not a list and is ignored (see storybloq validate)."];
  const lines: string[] = [];
  if (view.entries.length > 0) {
    const shown = view.entries.map((e) =>
      e.state === "found" && e.target ? `${shownStoredId(displayIdOf(e.target))} (${e.target.status})` : `${shownStoredId(e.raw)} (${e.state})`);
    lines.push(`Possible duplicates recorded at filing: ${shown.join(", ")}`);
  }
  if (view.malformed.length > 0) lines.push(`Possible duplicates: ${view.malformed.length} malformed entr${view.malformed.length === 1 ? "y" : "ies"} skipped`);
  return lines;
}

export function formatSnapshotResult(
  result: { filename: string; retained: number; pruned: number },
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(result), null, 2);
  }
  let line = `Snapshot saved: ${result.filename} (${result.retained} retained`;
  if (result.pruned > 0) line += `, ${result.pruned} pruned`;
  line += ")";
  return line;
}

export function formatRecap(
  recap: RecapResult,
  state: ProjectState,
  format: OutputFormat,
  /** ISS-1427 C2: the watch cue's since, given only while a pair is active. */
  watchSince?: string,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(recap), null, 2);
  }

  const lines: string[] = [];

  if (!recap.snapshot) {
    // No snapshot fallback -- show status + note
    lines.push(`# ${escapeMarkdownInline(state.config.project)} -- Recap`);
    lines.push("");
    lines.push("No snapshot found. Run `storybloq snapshot` to enable session diffs.");
    lines.push("");
    lines.push(`Tickets: ${ticketCompletion(state)}, ${state.blockedCount} blocked`);
    lines.push(issueLine(state));
  } else {
    lines.push(`# ${escapeMarkdownInline(state.config.project)} -- Recap`);
    lines.push("");
    lines.push(`Since snapshot: ${recap.snapshot.createdAt}`);
    // The SAME line status prints, on BOTH recap branches. It was wired only
    // into the no-snapshot fallback below, so the branch a reader actually
    // reaches -- the one with a snapshot -- never showed it, and the plan
    // recorded the line as delivered on the strength of the other branch.
    lines.push(issueLine(state));
    if (recap.partial) {
      lines.push("**Note:** Snapshot was taken from a project with integrity warnings. Diff may be incomplete.");
    }
    if (recap.staleness) {
      if (recap.staleness.status === "diverged") {
        // Genuinely anomalous: the snapshot's commit is no longer in history, so
        // the diff below may compare against work that no longer exists. Keeps the
        // Warning prefix.
        lines.push("**Warning:** Snapshot commit is not an ancestor of current HEAD (history diverged; possible rebase, force-push, or branch switch).");
      } else if (recap.staleness.status === "behind" && (recap.staleness.commitsBehind ?? 0) > 0) {
        // ISS-889: being behind HEAD is the ORDINARY state of a snapshot -- you
        // take one, then you keep working. Labelling routine progress a warning
        // teaches readers to skip the prefix, which costs the diverged case above
        // the attention it actually needs. Stated as the plain fact it is; the
        // count is there for anyone who wants to judge how stale that is.
        const commits = recap.staleness.commitsBehind ?? 0;
        lines.push(`Snapshot is ${commits} commit${commits === 1 ? "" : "s"} behind HEAD.`);
      }
    }

    const changes = recap.changes!;
    const hasChanges = hasAnyChanges(changes);

    if (!hasChanges) {
      lines.push("");
      lines.push("No changes since last snapshot.");
    } else {
      // Phase transitions
      if (changes.phases.statusChanged.length > 0) {
        lines.push("");
        lines.push("## Phase Transitions");
        for (const p of changes.phases.statusChanged) {
          lines.push(`- **${escapeMarkdownInline(p.name)}** (${p.id}): ${p.from} → ${p.to}`);
        }
      }

      // Ticket changes
      const ticketChanges = changes.tickets;
      if (ticketChanges.added.length > 0 || ticketChanges.removed.length > 0 || ticketChanges.statusChanged.length > 0 || ticketChanges.descriptionChanged.length > 0 || ticketChanges.withdrawn.length > 0 || ticketChanges.withdrawalCleared.length > 0) {
        lines.push("");
        lines.push("## Tickets");
        for (const t of ticketChanges.statusChanged) {
          lines.push(`- ${displayIdOf(t)}: ${escapeMarkdownInline(t.title)} -- ${t.from} → ${t.to}`);
        }
        for (const t of ticketChanges.added) {
          lines.push(`- ${displayIdOf(t)}: ${escapeMarkdownInline(t.title)} -- **new**`);
        }
        for (const t of ticketChanges.removed) {
          lines.push(`- ${displayIdOf(t)}: ${escapeMarkdownInline(t.title)} -- **removed**`);
        }
        for (const t of ticketChanges.descriptionChanged) {
          lines.push(`- ${displayIdOf(t)}: description updated`);
        }
        for (const t of ticketChanges.withdrawn) {
          lines.push(`- Withdrawn: ${displayIdOf(t)} (${escapeMarkdownInline(t.reason)})`);
        }
        for (const t of ticketChanges.withdrawalCleared) {
          lines.push(`- No longer withdrawn: ${displayIdOf(t)}`);
        }
      }

      // Issue changes
      const issueChanges = changes.issues;
      if (issueChanges.added.length > 0 || issueChanges.resolved.length > 0 || issueChanges.statusChanged.length > 0 || issueChanges.impactChanged.length > 0) {
        lines.push("");
        lines.push("## Issues");
        for (const i of issueChanges.resolved) {
          lines.push(`- ${displayIdOf(i)}: ${escapeMarkdownInline(i.title)} -- **resolved**`);
        }
        for (const i of issueChanges.statusChanged) {
          lines.push(`- ${displayIdOf(i)}: ${escapeMarkdownInline(i.title)} -- ${i.from} → ${i.to}`);
        }
        for (const i of issueChanges.added) {
          lines.push(`- ${displayIdOf(i)}: ${escapeMarkdownInline(i.title)} -- **new**`);
        }
        for (const i of issueChanges.impactChanged) {
          lines.push(`- ${displayIdOf(i)}: impact updated`);
        }
      }

      // Blocker changes
      if (changes.blockers.added.length > 0 || changes.blockers.cleared.length > 0) {
        lines.push("");
        lines.push("## Blockers");
        for (const name of changes.blockers.cleared) {
          lines.push(`- ${escapeMarkdownInline(name)} -- **cleared**`);
        }
        for (const name of changes.blockers.added) {
          lines.push(`- ${escapeMarkdownInline(name)} -- **new**`);
        }
      }

      // Handover changes
      if (changes.handovers && (changes.handovers.added.length > 0 || changes.handovers.removed.length > 0)) {
        lines.push("");
        lines.push("## Handovers");
        for (const h of changes.handovers.added) {
          lines.push(`- ${h} -- **new**`);
        }
        for (const h of changes.handovers.removed) {
          lines.push(`- ${h} -- removed`);
        }
      }

      // Note changes
      if (changes.notes && (changes.notes.added.length > 0 || changes.notes.removed.length > 0 || changes.notes.updated.length > 0)) {
        lines.push("");
        lines.push("## Notes");
        for (const n of changes.notes.added) {
          lines.push(`- ${displayIdOf(n)}: added`);
        }
        for (const n of changes.notes.removed) {
          lines.push(`- ${displayIdOf(n)}: removed`);
        }
        for (const n of changes.notes.updated) {
          lines.push(`- ${displayIdOf(n)}: updated (${n.changedFields.join(", ")})`);
        }
      }

      // Lesson changes
      if (changes.lessons && (changes.lessons.added.length > 0 || changes.lessons.removed.length > 0 || changes.lessons.updated.length > 0 || changes.lessons.reinforced.length > 0)) {
        lines.push("");
        lines.push("## Lessons");
        for (const l of changes.lessons.added) {
          lines.push(`- ${displayIdOf(l)}: ${escapeMarkdownInline(l.title)} -- **new**`);
        }
        for (const l of changes.lessons.removed) {
          lines.push(`- ${displayIdOf(l)}: ${escapeMarkdownInline(l.title)} -- removed`);
        }
        for (const l of changes.lessons.updated) {
          lines.push(`- ${displayIdOf(l)}: updated (${l.changedFields.join(", ")})`);
        }
        for (const l of changes.lessons.reinforced) {
          lines.push(`- ${displayIdOf(l)}: ${escapeMarkdownInline(l.title)} -- reinforced (${l.from} → ${l.to})`);
        }
      }
    }
  }

  // Suggested actions (always shown)
  const actions = recap.suggestedActions;
  lines.push("");
  lines.push("## Suggested Actions");

  if (actions.nextTicket) {
    lines.push(`- **Next:** ${displayIdOf(actions.nextTicket)} -- ${escapeMarkdownInline(actions.nextTicket.title)}${actions.nextTicket.phase ? ` (${actions.nextTicket.phase})` : ""}`);
  }

  if (actions.highSeverityIssues.length > 0) {
    // T-320 commit 4: show at most the first five (already sorted
    // critical-before-high, then discoveredDate, then displayId by
    // buildRecap); report anything past that as a per-severity overflow line
    // rather than silently dropping it.
    const shown = actions.highSeverityIssues.slice(0, 5);
    for (const i of shown) {
      lines.push(`- **${i.severity} issue:** ${displayIdOf(i)} -- ${escapeMarkdownInline(i.title)}`);
    }
    const omitted = actions.highSeverityIssues.slice(5);
    if (omitted.length > 0) {
      const criticalOmitted = omitted.filter((i) => i.severity === "critical").length;
      const highOmitted = omitted.filter((i) => i.severity === "high").length;
      const parts: string[] = [];
      if (criticalOmitted > 0) parts.push(`${criticalOmitted} critical`);
      if (highOmitted > 0) parts.push(`${highOmitted} high`);
      lines.push(`- *(${omitted.length} more issue${omitted.length === 1 ? "" : "s"} omitted: ${parts.join(", ")})*`);
    }
  }

  if (actions.recentlyClearedBlockers.length > 0) {
    lines.push(`- **Recently cleared:** ${actions.recentlyClearedBlockers.map(escapeMarkdownInline).join(", ")}`);
  }

  // ISSUE-FLOW NUDGE. Fires on the RECORD-DATE BALANCE and says so in the same
  // breath, because the two are not the same claim: a single `resolvedDate`
  // cannot represent a close-reopen-close cycle and a deleted issue leaves no
  // record at all, so this balance and the open backlog can move in opposite
  // directions. Asserting backlog growth here would be a claim the records do
  // not support.
  //
  // NULL means the issue records were not available to this caller, and that is
  // NOT a balance of zero: no line, no nudge.
  const nudgeFlow = statusIssueFlow(state);
  const nudged = nudgeFlow !== null && nudgeFlow.net > 0;
  if (nudged) {
    lines.push(
      `- **Issue flow:** ${nudgeFlow.opened} opened / ${nudgeFlow.resolved} resolved `
      + `in the last ${nudgeFlow.windowDays}d by record date (net +${nudgeFlow.net}). `
      + "That is a balance of record dates among retained issues, NOT a change in "
      + "the open backlog.",
    );
  }

  if (!actions.nextTicket && actions.highSeverityIssues.length === 0 && actions.recentlyClearedBlockers.length === 0 && !nudged) {
    lines.push("- No urgent actions.");
  }

  if (watchSince !== undefined) lines.push("", watchCue(watchSince));

  return lines.join("\n");
}

export function formatExport(
  state: ProjectState,
  mode: "all" | "phase",
  phaseId: string | null,
  format: OutputFormat,
): string {
  if (mode === "phase" && phaseId) {
    return formatPhaseExport(state, phaseId, format);
  }
  return formatFullExport(state, format);
}

function formatPhaseExport(
  state: ProjectState,
  phaseId: string,
  format: OutputFormat,
): string {
  const phase = state.roadmap.phases.find((p) => p.id === phaseId);
  if (!phase) {
    // Should be caught upstream, but defensive
    return formatError("not_found", `Phase "${phaseId}" not found`, format);
  }

  const phaseStatus = state.phaseStatus(phaseId);
  const leaves = state.phaseTickets(phaseId);

  // Collect umbrella ancestors
  const umbrellaAncestors = new Map<string, Ticket>();
  for (const leaf of leaves) {
    if (leaf.parentTicket) {
      const parent = state.ticketByID(leaf.parentTicket);
      if (parent && !umbrellaAncestors.has(parent.id)) {
        umbrellaAncestors.set(parent.id, parent);
      }
    }
  }

  // Cross-phase dependencies
  const crossPhaseDeps = new Map<string, Ticket>();
  for (const leaf of leaves) {
    for (const blockerId of leaf.blockedBy) {
      const blocker = state.ticketByID(blockerId);
      if (blocker && blocker.phase !== phaseId && !crossPhaseDeps.has(blocker.id)) {
        crossPhaseDeps.set(blocker.id, blocker);
      }
    }
  }

  // Related issues
  const relatedIssues = state.activeIssues.filter(
    (i) =>
      i.status !== "resolved" &&
      (i.phase === phaseId ||
        i.relatedTickets.some((tid) => {
          const t = state.ticketByID(tid);
          return t && t.phase === phaseId;
        })),
  );

  // Active blockers
  const activeBlockers = state.roadmap.blockers.filter(
    (b) => !isBlockerCleared(b),
  );

  if (format === "json") {
    return JSON.stringify(
      successEnvelope({
        phase: { id: phase.id, name: phase.name, description: phase.description, status: phaseStatus },
        tickets: leaves.map((t) => ({ id: t.id, title: t.title, status: t.status, type: t.type, order: t.order, ...exportTicketLean(t) })),
        umbrellaAncestors: [...umbrellaAncestors.values()].map((t) => ({ id: t.id, title: t.title })),
        crossPhaseDependencies: [...crossPhaseDeps.values()].map((t) => ({ id: t.id, title: t.title, status: t.status, phase: t.phase, ...exportTicketLean(t) })),
        issues: relatedIssues.map((i) => exportIssueRow(i)),
        blockers: activeBlockers.map((b) => ({ name: b.name, note: b.note ?? null })),
      }),
      null,
      2,
    );
  }

  const lines: string[] = [];
  lines.push(`# ${escapeMarkdownDocument(phase.name)} (${phase.id})`);
  lines.push("");
  lines.push(`Status: ${phaseStatus}`);
  if (phase.description) {
    lines.push(`Description: ${escapeMarkdownDocument(phase.description)}`);
  }

  if (leaves.length > 0) {
    lines.push("");
    lines.push("## Tickets");
    for (const t of leaves) {
      const indicator = t.status === "complete" ? "[x]" : t.status === "inprogress" ? "[~]" : "[ ]";
      const parentLabel = t.parentTicket && umbrellaAncestors.has(t.parentTicket) ? ` (under ${resolveTicketRefDisplay(t.parentTicket, state)})` : "";
      lines.push(`${indicator} ${displayIdOf(t)}: ${escapeMarkdownDocument(t.title)}${exportTicketWithdrawalTag(t)}${parentLabel}`);
    }
  }

  if (crossPhaseDeps.size > 0) {
    lines.push("");
    lines.push("## Cross-Phase Dependencies");
    for (const [, dep] of crossPhaseDeps) {
      lines.push(`- ${displayIdOf(dep)}: ${escapeMarkdownDocument(dep.title)} [${dep.status}]${exportTicketWithdrawalTag(dep)} (${dep.phase ?? "unphased"})`);
    }
  }

  if (relatedIssues.length > 0) {
    lines.push("");
    lines.push("## Open Issues");
    for (const i of relatedIssues) {
      lines.push(`- ${displayIdOf(i)} [${i.severity}]: ${escapeMarkdownDocument(i.title)}${exportDispositionTag(i)}${exportAddendaTag(i)}`);
    }
  }

  if (activeBlockers.length > 0) {
    lines.push("");
    lines.push("## Active Blockers");
    for (const b of activeBlockers) {
      lines.push(`- ${escapeMarkdownDocument(b.name)}${b.note ? ` -- ${escapeMarkdownDocument(b.note)}` : ""}`);
    }
  }

  return lines.join("\n");
}

/**
 * The fields a non-colliding export row keeps: the summary, every T-486 raw
 * key, and `effective`. `displayId` comes from the loaded record (stored on a
 * hash file, derived on a legacy one), so both filename forms give a row a
 * person can read and match.
 */
const EXPORT_ISSUE_KEYS = [
  "id", "displayId", "title", "severity", "status",
  "disposition", "dispositionReason", "dispositionRef", "dispositionFor", "duplicateOf", "resolutionKind",
  "effective",
] as const;

/**
 * T-486: an export issue row, projected from the one JSON body so export
 * cannot drift from get and list. A non-colliding row keeps only the lean
 * set (the whole record would multiply the export several times over); a
 * row whose record uses a reserved name is the collision body itself, the
 * untouched loaded record under `stored` beside `effective`.
 */
/**
 * ISS-1509: an issue's addenda in Markdown, oldest first, after the impact.
 * Malformed elements are counted, never shown; a malformed container is named.
 */
function formatAddendaSection(issue: Issue): string[] {
  const view = readAddenda(issue);
  if (view.container === "absent" || (view.container === "array" && view.total === 0)) return [];
  const out = ["", "## Addenda", ""];
  if (view.container === "malformed") {
    out.push("The stored addenda value is not an array and is ignored (see storybloq validate).");
    return out;
  }
  for (const e of addendaNewestFirst(view.entries).reverse()) {
    const where = e.location && e.location.length > 0 ? ` (${e.location.map(escapeMarkdownInline).join(", ")})` : "";
    out.push(`### ${e.date} ${escapeMarkdownInline(e.id)}${where}`, "", fencedBlock(e.text), "");
  }
  if (view.malformed.length > 0) {
    out.push(`${view.malformed.length} malformed ${view.malformed.length === 1 ? "entry" : "entries"} skipped (see storybloq validate).`);
  }
  while (out[out.length - 1] === "") out.pop();
  return out;
}

/** ISS-1509: an exported issue line names how many findings were appended, and how many are malformed. */
function exportAddendaTag(issue: Issue): string {
  const view = readAddenda(issue);
  if (view.container === "malformed") return " (addenda: malformed)";
  if (view.total === 0) return "";
  const bad = view.malformed.length > 0 ? `, ${view.malformed.length} malformed` : "";
  return ` (+${view.entries.length} ${view.entries.length === 1 ? "addendum" : "addenda"}${bad})`;
}

function exportIssueRow(issue: Issue): Record<string, unknown> {
  const body = issueJsonBody(issue);
  if (Object.prototype.hasOwnProperty.call(body, "stored")) return body;
  const row: Record<string, unknown> = {};
  for (const key of EXPORT_ISSUE_KEYS) {
    if (body[key] !== undefined) row[key] = body[key];
  }
  return row;
}

/**
 * An exported issue line's disposition, as list shows it, with the evidence
 * only while it is bound: ` {owner_gated: reason [ref]}`, or "" when none.
 */
/** T-486 U2-5: what a lean export ticket row adds: the display id and the withdrawal, never the full body. */
function exportTicketLean(t: Ticket): { displayId: string; resolutionKind: "withdrawn" | null; effective: TicketEffectiveJson } {
  const effective = ticketEffectiveJson(t);
  return { displayId: displayIdOf(t), resolutionKind: effective.resolutionKind, effective };
}

/** T-486 U2-5: ` {withdrawn: reason}` on an export line while the withdrawal is effective. */
function exportTicketWithdrawalTag(t: Ticket): string {
  const view = ticketResolutionKindView(t);
  return view.state === "effective" ? ` {withdrawn: ${escapeMarkdownDocument(view.reason!)}}` : "";
}

function exportDispositionTag(issue: Issue): string {
  if (!issue.disposition) return "";
  const evidence = dispositionEvidenceView(issue);
  const detail = evidence.state === "effective"
    ? `: ${escapeMarkdownDocument(evidence.reason!)} [${escapeMarkdownDocument(evidence.ref!)}]`
    : "";
  return ` {${issue.disposition}${detail}}`;
}

function formatFullExport(
  state: ProjectState,
  format: OutputFormat,
): string {
  const phases = phasesWithStatus(state);

  if (format === "json") {
    return JSON.stringify(
      successEnvelope({
        project: state.config.project,
        phases: phases.map((p) => ({
          id: p.phase.id,
          name: p.phase.name,
          description: p.phase.description,
          status: p.status,
          tickets: state.phaseTickets(p.phase.id).map((t) => ({
            id: t.id,
            title: t.title,
            status: t.status,
            type: t.type,
            ...exportTicketLean(t),
          })),
        })),
        issues: state.activeIssues.map((i) => exportIssueRow(i)),
        notes: state.activeNotes.map((n) => ({
          id: n.id,
          title: n.title,
          status: n.status,
          tags: n.tags,
        })),
        lessons: state.activeLessons.filter((l) => l.status === "active").map((l) => ({
          id: l.id,
          title: l.title,
          content: l.content,
          tags: l.tags,
          reinforcements: l.reinforcements,
        })),
        blockers: state.roadmap.blockers.map((b) => ({
          name: b.name,
          cleared: isBlockerCleared(b),
          note: b.note ?? null,
        })),
      }),
      null,
      2,
    );
  }

  const lines: string[] = [];
  lines.push(`# ${escapeMarkdownDocument(state.config.project)} -- Full Export`);
  lines.push("");
  lines.push(`Tickets: ${ticketCompletion(state)}`);
  lines.push(`Issues: ${state.activeIssueCount} open`);
  lines.push(`Notes: ${state.activeNoteCount} active, ${state.archivedNoteCount} archived`);
  lines.push(`Lessons: ${state.activeLessonCount} active, ${state.deprecatedLessonCount} deprecated`);

  lines.push("");
  lines.push("## Phases");
  for (const p of phases) {
    const indicator = p.status === "complete" ? "[x]" : p.status === "inprogress" ? "[~]" : "[ ]";
    lines.push("");
    lines.push(`### ${indicator} ${escapeMarkdownDocument(p.phase.name)} (${p.phase.id})`);
    if (p.phase.description) {
      lines.push(escapeMarkdownDocument(p.phase.description));
    }
    const tickets = state.phaseTickets(p.phase.id);
    if (tickets.length > 0) {
      lines.push("");
      for (const t of tickets) {
        const ti = t.status === "complete" ? "[x]" : t.status === "inprogress" ? "[~]" : "[ ]";
        lines.push(`${ti} ${displayIdOf(t)}: ${escapeMarkdownDocument(t.title)}${exportTicketWithdrawalTag(t)}`);
      }
    }
  }

  if (state.activeIssues.length > 0) {
    lines.push("");
    lines.push("## Issues");
    for (const i of state.activeIssues) {
      const kind = effectiveResolutionKind(i);
      const resolved = i.status === "resolved" ? ` ✓${kind ? ` (${kind})` : ""}` : "";
      lines.push(`- ${displayIdOf(i)} [${i.severity}]: ${escapeMarkdownDocument(i.title)}${resolved}${exportDispositionTag(i)}${exportAddendaTag(i)}`);
    }
  }

  const activeNotes = state.activeNotes.filter((n) => n.status === "active");
  if (activeNotes.length > 0) {
    lines.push("");
    lines.push("## Notes");
    for (const n of activeNotes) {
      const title = n.title ?? displayIdOf(n);
      const tagInfo = n.tags.length > 0 ? ` (${n.tags.map(escapeMarkdownDocument).join(", ")})` : "";
      lines.push(`- ${displayIdOf(n)}: ${escapeMarkdownDocument(title)}${tagInfo}`);
    }
  }

  const activeLessons = state.activeLessons.filter((l) => l.status === "active");
  if (activeLessons.length > 0) {
    lines.push("");
    lines.push("## Lessons");
    for (const l of activeLessons) {
      const reinforced = l.reinforcements > 0 ? ` (×${l.reinforcements})` : "";
      const tagInfo = l.tags.length > 0 ? ` [${l.tags.map(escapeMarkdownDocument).join(", ")}]` : "";
      lines.push(`- ${displayIdOf(l)}: ${escapeMarkdownDocument(l.title)}${reinforced}${tagInfo}`);
    }
  }

  const blockers = state.roadmap.blockers;
  if (blockers.length > 0) {
    lines.push("");
    lines.push("## Blockers");
    for (const b of blockers) {
      const cleared = isBlockerCleared(b) ? "[x]" : "[ ]";
      lines.push(`${cleared} ${escapeMarkdownDocument(b.name)}${b.note ? ` -- ${escapeMarkdownDocument(b.note)}` : ""}`);
    }
  }

  return lines.join("\n");
}

function hasAnyChanges(diff: SnapshotDiff): boolean {
  return (
    diff.tickets.added.length > 0 ||
    diff.tickets.removed.length > 0 ||
    diff.tickets.statusChanged.length > 0 ||
    diff.tickets.descriptionChanged.length > 0 ||
    diff.tickets.withdrawn.length > 0 ||
    diff.tickets.withdrawalCleared.length > 0 ||
    diff.issues.added.length > 0 ||
    diff.issues.resolved.length > 0 ||
    diff.issues.statusChanged.length > 0 ||
    diff.issues.impactChanged.length > 0 ||
    diff.blockers.added.length > 0 ||
    diff.blockers.cleared.length > 0 ||
    diff.phases.added.length > 0 ||
    diff.phases.removed.length > 0 ||
    diff.phases.statusChanged.length > 0 ||
    (diff.notes?.added.length ?? 0) > 0 ||
    (diff.notes?.removed.length ?? 0) > 0 ||
    (diff.notes?.updated.length ?? 0) > 0 ||
    (diff.handovers?.added.length ?? 0) > 0 ||
    (diff.handovers?.removed.length ?? 0) > 0 ||
    (diff.lessons?.added.length ?? 0) > 0 ||
    (diff.lessons?.removed.length ?? 0) > 0 ||
    (diff.lessons?.updated.length ?? 0) > 0 ||
    (diff.lessons?.reinforced.length ?? 0) > 0
  );
}

// --- Selftest ---

export function formatSelftestResult(
  result: SelftestResult,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(result), null, 2);
  }

  const lines: string[] = ["# Self-test Report", ""];

  // Group results by entity
  const entities: Array<"ticket" | "issue" | "note" | "lesson"> = ["ticket", "issue", "note", "lesson"];
  for (const entity of entities) {
    const checks = result.results.filter((r) => r.entity === entity);
    if (checks.length === 0) continue;
    lines.push(`## ${entity.charAt(0).toUpperCase() + entity.slice(1)}`);
    for (const check of checks) {
      const mark = check.passed ? "[x]" : "[ ]";
      const suffix = check.passed ? "" : ` -- ${check.detail}`;
      lines.push(`- ${mark} ${check.step}${suffix}`);
    }
    lines.push("");
  }

  if (result.cleanupErrors.length > 0) {
    lines.push("## Cleanup Warnings");
    lines.push("");
    for (const err of result.cleanupErrors) {
      lines.push(`- ${err}`);
    }
    lines.push("");
  }

  if (result.warnings.length > 0) {
    lines.push("## Warnings");
    lines.push("");
    for (const warning of result.warnings) lines.push(`- ${warning}`);
    lines.push("");
  }

  lines.push(`Result: ${result.passed}/${result.total} passed`);
  return lines.join("\n");
}

// --- Private Helpers ---

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen - 3) + "...";
}

function formatTicketOneLiner(t: Ticket, state: ProjectState): string {
  const status = t.status === "complete" ? "[x]" : t.status === "inprogress" ? "[~]" : "[ ]";
  const blocked = state.isBlocked(t) ? " [BLOCKED]" : "";
  // T-537: a checkpoint's stored status says nothing about its answer.
  const checkpoint = checkpointSummary(t);
  const mark = checkpoint ? ` [checkpoint ${checkpoint.state}]` : "";
  return `${status} ${displayIdOf(t)}: ${escapeMarkdownInline(t.title)}${withdrawnMark(t)}${mark}${blocked}`;
}

/** T-486 U2-5: a ticket line keeps `[x]` and says `(withdrawn)` while the withdrawal is effective. */
function withdrawnMark(t: Ticket): string {
  return isEffectivelyWithdrawn(t) ? " (withdrawn)" : "";
}

/** T-486 U2-5: `complete (withdrawn): <reason>` while effective; a stale or malformed kind shows the stored status. */
function ticketStatusText(ticket: Ticket): string {
  const view = ticketResolutionKindView(ticket);
  return view.state === "effective" ? `${ticket.status} (withdrawn): ${escapeMarkdownInline(view.reason!)}` : ticket.status;
}

// --- Reference ---

export interface CommandEntry {
  readonly name: string;
  readonly description: string;
  readonly usage: string;
  readonly flags?: readonly string[];
}

export interface McpToolEntry {
  readonly name: string;
  readonly description: string;
  readonly params?: readonly string[];
}

export function formatReference(
  commands: readonly CommandEntry[],
  mcpTools: readonly McpToolEntry[],
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope({ commands, mcpTools }), null, 2);
  }

  const lines: string[] = [];
  lines.push("# storybloq Reference");
  lines.push("");
  lines.push("## CLI Commands");
  lines.push("");
  lines.push("### JSON output envelope");
  lines.push("");
  lines.push('`--format json` returns `{"version":1,"data":...}` or `{"version":1,"error":{"code":...,"message":...}}`; `invalid_record`: a file that failed to load. Partial loads add `warnings`, exit 3. `--raw` unwraps success `data`, preserves errors, drops warnings; the exit code still signals them. `gc`, `conflicts list/show`, `resolve` and `team reserve` return `{"ok","data"}`; `team init/setup`, `session list/show` and Bus commands have their own shapes; all of these reject `--raw`. `--help` names each shape. Round-trip via JSON: `update --stdin` strips render fences and warns.');
  lines.push("");
  lines.push("Positionals follow the command; ? marks optional flags. `--help` gives types and choices, `reference --format json` full usage.");
  lines.push("");
  for (const cmd of commands) {
    // A usage with alternatives ("storybloq x <a> | storybloq x --b") renders each form with its own flags.
    const forms = cmd.usage.split(" | storybloq ").map((u, i) => (i === 0 ? u : `storybloq ${u}`));
    const rendered = forms.map((form) => {
      const suffix = form.slice(`storybloq ${cmd.name}`.length);
      const positionals = suffix.split(/\s+\[?--/)[0]!.trim();
      const flags = (cmd.flags ?? [])
        .filter((flag) => forms.length === 1 || form.includes(flag))
        .map((flag) => flag + (form.includes(`[${flag}`) ? "?" : ""));
      const argumentsList = flags.length ? ` (${flags.join(", ")})` : "";
      return `**${cmd.name}${positionals ? ` ${positionals}` : ""}**${argumentsList}`;
    });
    lines.push(`- ${rendered.join(" | ")} - ${cmd.description}`);
  }
  lines.push("");

  lines.push("## MCP Tools");
  lines.push("");
  lines.push("Base tools below register in full mode (a .story/ project); storybloq_bus_* always register there and with the Bus off or uninitialized return setup guidance (`storybloq bus setup`, no MCP restart). Former names still work: storybloq_capability_<action>, storybloq_term_<action>, storybloq_ruling_<action>, storybloq_checkpoint_<action>, storybloq_earmark_<action>.");
  lines.push("");
  // Option D (reference budget): full-mode tools print no parameter list; the client's tool schema and the JSON reference carry them.
  lines.push("Argument names: `storybloq reference --format json` (? means optional). Types and constraints: the client's tool schema. Handlers may require combinations per action.");
  lines.push("");
  for (const tool of mcpTools) {
    lines.push(`- **${tool.name}** - ${tool.description}`);
  }

  lines.push("");
  lines.push("### MCP Tools (degraded mode)");
  lines.push("");
  lines.push("With no .story/ project on the path, the MCP server starts degraded and registers only:");
  lines.push("");
  lines.push("- **storybloq_session_guard** (clientTaskId?) -- the ownership verdict; the skill runs this Step 0.5 guard first");
  lines.push("- **storybloq_session_intel** (format?, sessionId?, transcript?, callerModel?, full?, clientTaskId?) -- context usage and session facts without a project");
  lines.push("- **storybloq_health** (format?, only?, refresh?) -- read-only tooling checks without a project");
  lines.push("- **storybloq_init** (name, type?, language?) -- bootstrap a .story/ project, then register the full tool set");
  lines.push("- **storybloq_setup_apply** (payload?, resume?, setup?, resolutions?) -- run an approved setup; the full tool set follows");
  lines.push("- **storybloq_status** (format?) -- setup guidance, not a project summary");
  lines.push("");
  lines.push("Destructive, admin, and git-integration workflows (delete, reconcile, conflicts, resolve, merge-driver, team, gc, repair, config, feedback) are CLI-only.");

  lines.push("");
  lines.push("## Review verdict artifacts");
  lines.push("");
  lines.push("Review JSON: `.story/sessions/<sessionId>/telemetry/reviews/<target>-<stage>-r<round>.json`. Generations after the first append `-g<generation>` before `.json`, keeping the `*-code-r*.json` glob; the payload carries it too. Redirects and plan-review rejects restart round numbering; old artifacts may mix pre-generation rounds with silently dropped collisions.");
  lines.push("");
  lines.push("### Joining a round to what produced it");
  lines.push("");
  lines.push("`backendRunIdKind` defines the scope of `backendRunId`; derive join quality from the ids, never a stored summary:");
  lines.push("");
  lines.push("| Kind | Scope | Exact join requires |");
  lines.push("|---|---|---|");
  lines.push("| `codex-session` | Thread spanning turns | `backendTurnId` too |");
  lines.push("| `agent-dispatch` | One dispatch/turn | Run id alone |");
  lines.push("| `lens-review` | One review invocation | Run id alone |");
  lines.push("");
  lines.push("A turn id without its parent run id, or a record with neither, joins nothing (`none`). Absence is never `exact`. `reviewAttemptId` identifies a round across state, artifact, and event sinks; deduplicate best-effort events by it. `itemAttemptId` identifies one work-item attempt across its rounds.");
  lines.push("");
  lines.push("With `itemAttemptId`, `generation` tracks replans within that attempt: redirects advance it when numbering restarts. Without it, there was no work item; generation only prevents filename collisions among unrelated `unknown` targets. Never count those generations as attempts or replans.");
  lines.push("");
  lines.push("### Reading absent values");
  lines.push("");
  lines.push("Fields are optional; missing means unrecorded, not measured-empty or old: records can omit backend ids when none were supplied, and work/item ids when no item existed. Missing `normalizerVersion` permits unnormalized severities like `blocking`; missing `artifactStatus` means existence unknown. `reviewerIdentity.evidence` separates observed execution from configuration: `configured` proves intent only; prefer `unknown`/`none` to a guessed model.");
  lines.push("");
  lines.push("`payloadConsistent` compares a verdict with its findings. Change-requesting verdicts with zero findings are repaired before becoming rounds and counted in `reviewRepairAttempts`; never sum the two.");
  lines.push("");
  lines.push("## /story design");
  lines.push("");
  lines.push("Evaluate frontend code against platform-specific design best practices.");
  lines.push("");
  lines.push("```");
  lines.push("/story design          # Auto-detect platform, evaluate frontend");
  lines.push("/story design web      # Against web best practices");
  lines.push("/story design ios      # Against iOS HIG");
  lines.push("/story design macos    # Against macOS HIG");
  lines.push("/story design android  # Against Material Design");
  lines.push("```");
  lines.push("");
  lines.push("Creates issues when storybloq MCP tools or CLI are available, skipping existing design issues so reruns add no duplicates; otherwise outputs a markdown checklist.");
  lines.push("");
  lines.push("## /story orchestrate");
  lines.push("");
  lines.push("Drive a federation or large backlog with a persistent ledger, lower-tier implementation agents where available, and independent review gates. `orchestrator-mode.md` has enrichment, sizing, the six-stage pipeline, workflow scripts, and rules.");
  lines.push("");
  lines.push("`/story orchestrate` needs explicit opt-in via AskUserQuestion before dispatch and refuses to start while a federation node has an active autonomous session. Needs callable background workflows or subagents. Claude also supports Agent View-backed `storybloq dispatch`; Codex dispatch is unshipped. `/story` may recommend it for a large backlog.");
  lines.push("");
  lines.push("## /story triage");
  lines.push("");
  lines.push("`/story triage` reads open issues against pinned HEAD, validates source provenance, finds fixed/duplicate findings and shared root causes, and reports priorities. It changes no issue or ticket. It offers once to save the report as a handover (explicit confirmation, snapshot first). `triage-mode.md` has the checks and report format.");
  lines.push("");
  lines.push("## /story bus");
  lines.push("");
  lines.push("Poll or coordinate through this task's local Bus endpoint. Peer content is advisory; confirmed review findings become canonical issues before any issue notice.");
  lines.push("");
  lines.push("`bus-mode.md` covers setup, endpoint binding, authority boundaries, acknowledgments, deterministic convergence, and the v1 no-wake boundary.");
  lines.push("");
  lines.push("## /story duet");
  lines.push("");
  lines.push("Coordinate an owner-paired manager and worker with a proved return route and persisted assignments (`duet-mode.md`). `/story duet` (Codex: `$story duet`) is a skill route, not a CLI command; it does not create tasks or enable Bus.");
  lines.push("");
  lines.push("## Common Workflows");
  lines.push("");
  lines.push("### Session Start");
  lines.push("1. `storybloq status` -- project overview");
  lines.push("2. `storybloq recap` -- what changed since last snapshot");
  lines.push("3. `storybloq handover latest` -- last session context");
  lines.push("4. `storybloq ticket next` -- what to work on");
  lines.push("");
  lines.push("### Session End");
  lines.push("1. `storybloq snapshot` -- save state for diffs");
  lines.push("2. `storybloq handover create --content <md>` -- write session handover");
  lines.push("");
  lines.push("### Project Setup");
  lines.push("1. `npm install -g @storybloq/storybloq@latest` - install CLI");
  lines.push("2. `storybloq setup --client all` - install Storybloq skill, MCP, and hooks for Claude Code and Codex");
  lines.push("3. `storybloq init --name my-project` - initialize .story/ in your project");
  lines.push("4. `storybloq update` - later: install the newest version and re-run setup, then restart the client");
  lines.push("");
  lines.push("## Troubleshooting");
  lines.push("");
  lines.push("- **MCP not connected or skill not available:** Run `storybloq setup --client all`");
  lines.push("- **CLI not found:** Run `npm install -g @storybloq/storybloq@latest`");
  lines.push("- **Stale data:** Run `storybloq validate` to check integrity");

  return lines.join("\n");
}

/**
 * ISS-1154: without `withActionability`, markdown output is byte-identical
 * to before this ticket -- the flag opt-in gates every new rendering
 * addition (actionability suffixes, the Excluded section, the
 * window-incomplete warning). MCP's JSON envelope carries the new fields
 * unconditionally regardless of this flag (2f) -- this gate is CLI-only.
 */
export function formatRecommendations(
  result: RecommendResult,
  state: ProjectState,
  format: OutputFormat,
  withActionability = false,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope({ ...result, isEmptyScaffold: state.isEmptyScaffold }), null, 2);
  }

  const windowIncomplete = isHandoverWindowIncomplete(result.unreadableHandoverCount);
  const hasNothingToShow = withActionability
    ? result.recommendations.length === 0 && result.excludedCount === 0 && !windowIncomplete
    : result.recommendations.length === 0;
  // T-481: waiting items are never recommended, but always named.
  const waitingLines = result.waiting ? formatWaitingSection(result.waiting, "## Waiting") : [];

  if (hasNothingToShow && waitingLines.length > 0) {
    return ["No recommendations.", "", ...waitingLines].join("\n");
  }
  if (hasNothingToShow) {
    if (state.isEmptyScaffold) {
      return "No recommendations yet -- this project needs tickets and phases. Run the /story setup flow to get started.";
    }
    if (state.config.type === "orchestrator") {
      return "No recommendations. Run storybloq status for federation overview.";
    }
    return "No recommendations -- all work is complete or blocked.";
  }

  const lines: string[] = ["# Recommendations", ""];

  if (withActionability && windowIncomplete) {
    lines.push(
      result.unreadableHandoverCount === null
        ? "_Warning: handover history could not be listed -- results may be incomplete._"
        : `_Warning: ${result.unreadableHandoverCount} handover file(s) could not be read -- results may be incomplete._`,
    );
    lines.push("");
  }

  for (let i = 0; i < result.recommendations.length; i++) {
    const rec = result.recommendations[i]!;
    const suffix =
      withActionability && rec.actionability
        ? ` (${rec.actionability.status} -- ${escapeMarkdownInline(rec.actionability.reason)})`
        : "";
    lines.push(
      `${i + 1}. **${escapeMarkdownInline(displayIdOf(rec))}** (${rec.kind}) -- ${escapeMarkdownInline(rec.title)}${suffix}`,
    );
    lines.push(`   _${escapeMarkdownInline(rec.reason)}_`);
    lines.push("");
  }

  if (result.totalCandidates > result.recommendations.length) {
    lines.push(
      `Showing ${result.recommendations.length} of ${result.totalCandidates} candidates.`,
    );
  }

  if (withActionability && result.excludedCount > 0) {
    lines.push("");
    const shown = result.excluded.length;
    lines.push(
      shown === result.excludedCount
        ? `## Excluded (${result.excludedCount})`
        : `## Excluded (${result.excludedCount} total, showing ${shown})`,
    );
    lines.push("");
    for (const entry of result.excluded) {
      lines.push(
        `- ${escapeMarkdownInline(displayIdOf(entry))}: ${escapeMarkdownInline(entry.title)} (${entry.actionability.status} -- ${escapeMarkdownInline(entry.actionability.reason)})`,
      );
    }
  }

  if (waitingLines.length > 0) {
    lines.push("");
    lines.push(...waitingLines);
  }

  return lines.join("\n");
}

export function formatReconcileResult(
  result: ReconcileResult,
  format: OutputFormat,
): string {
  if (format === "json") {
    if (!result.ok) return JSON.stringify({ ok: false, errors: result.errors }, null, 2);
    const remedy = result.plan.renames.length > 0 ? ENABLE_GIT_REFS_REMEDY : undefined;
    return JSON.stringify(successEnvelope({ ...result.plan, ...(remedy && { remedy }) }), null, 2);
  }
  if (!result.ok) {
    const lines = ["# Reconcile Failed", ""];
    for (const err of result.errors) {
      lines.push(`- ${escapeMarkdownInline(err)}`);
    }
    return lines.join("\n");
  }
  const { plan } = result;
  if (plan.renames.length === 0) {
    return "No duplicate displayIds found. Project is clean.";
  }
  const lines = ["# Reconcile Plan", "", `${plan.renames.length} rename(s) needed:`, ""];
  lines.push("| Type | ID | Old DisplayId | New DisplayId | Reason |");
  lines.push("|------|----|---------------|---------------|--------|");
  for (const r of plan.renames) {
    lines.push(`| ${r.entityType} | ${escapeMarkdownInline(r.id)} | ${escapeMarkdownInline(r.oldDisplayId)} | ${escapeMarkdownInline(r.newDisplayId)} | ${escapeMarkdownInline(r.reason)} |`);
  }
  if (plan.warnings.length > 0) {
    lines.push("", "## Warnings", "");
    for (const w of plan.warnings) {
      lines.push(`- ${escapeMarkdownInline(w.message)}`);
    }
  }
  // ISS-1190: the same one-line remedy the create-time warning and team
  // doctor print, whenever this collision-finding run actually found one.
  lines.push("", `${escapeMarkdownInline(ENABLE_GIT_REFS_REMEDY)}`);
  return lines.join("\n");
}

export function formatDoctorResult(
  result: DoctorResult,
  format: OutputFormat,
): string {
  if (format === "json") {
    return JSON.stringify(successEnvelope(result), null, 2);
  }
  if (result.findings.length === 0) {
    return "Team doctor: all checks passed.";
  }
  const lines = ["# Team Doctor", ""];
  lines.push(`${result.errorCount} error(s), ${result.warningCount} warning(s), ${result.infoCount} info`);
  lines.push("");

  const grouped: Record<string, typeof result.findings> = { error: [], warning: [], info: [] };
  for (const f of result.findings) {
    grouped[f.severity]!.push(f);
  }

  for (const severity of ["error", "warning", "info"] as const) {
    const group = grouped[severity]!;
    if (group.length === 0) continue;
    lines.push(`## ${severity.charAt(0).toUpperCase() + severity.slice(1)}s`, "");
    for (const f of group) {
      const entityPart = f.entity ? ` (${escapeMarkdownInline(f.entity)})` : "";
      lines.push(`- **${f.code}**${entityPart}: ${escapeMarkdownInline(f.message)}`);
      if (f.repair) {
        if ("command" in f.repair) {
          lines.push(`  Fix: \`${f.repair.command.map(shellQuote).join(" ")}\``);
        } else {
          for (const step of f.repair.manualSteps) {
            lines.push(`  Fix: ${escapeMarkdownInline(step)}`);
          }
        }
      }
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

function shellQuote(arg: string): string {
  if (/^[a-zA-Z0-9_./@:-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}
