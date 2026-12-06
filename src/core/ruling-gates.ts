/**
 * T-567 create-time gates. Pure validators: none of them reads the ledger or
 * writes anything. Each caller runs them inside its own lock, before any write.
 *
 * This file holds the answer-shape gate (plan 5a). A ruling is the owner's
 * answer recorded verbatim; a bare "yes" or "option B" means nothing to the
 * next reader unless the question it answers is recorded beside it.
 */
import { CliValidationError } from "../cli/helpers.js";
import { validateSupersedeCandidate, type CitationResolutionContext, type UpwardBoard } from "./ruling.js";
import { endingOf, isBinding, isEffectivelyAccepted } from "./ruling-lifecycle.js";
import type { Ruling } from "../models/ruling.js";

/** Trimmed text shorter than this needs a context. */
export const SHORT_RULING_TEXT = 40;

const ANSWER_SHAPES: readonly RegExp[] = [
  /^(yes|no|agreed|sure|ok|okay)[.!]*$/i,
  /^[a-z0-9][.)]?$/i,
  /^option\s+\w+[.!]*$/i,
  /^(the recommendation|go with the recommendation|as recommended)[.!]*$/i,
];

/** The whole trimmed text is a bare answer: yes, a letter, "option B", "as recommended". */
export function isAnswerShaped(text: string): boolean {
  const t = text.trim();
  return ANSWER_SHAPES.some((re) => re.test(t));
}

/** The text points at an option or a recommendation that is not recorded with it. */
export function referencesOption(text: string): boolean {
  return /\boption\s+\w+/i.test(text) || /\brecommend(ation|ed)\b/i.test(text);
}

/** The text reads as a question rather than an answer. */
export function isQuestionShaped(text: string): boolean {
  const t = text.trim();
  return t.endsWith("?") || /^(what|why|how)\b/i.test(t);
}

/** A narrative field counts only when it says something more than a bare answer. */
function counts(value: string | undefined): boolean {
  return value !== undefined && value.trim().length > 0 && !isAnswerShaped(value);
}

export interface RulingTextInput {
  readonly text: string;
  readonly context?: string;
  readonly alternatives?: string;
  /** false skips only the question-shape check. Never stored. */
  readonly asQuestion?: boolean;
}

export type RulingTextProblem =
  | { readonly code: "ruling_text_question_shaped"; readonly message: string }
  | { readonly code: "ruling_context_required"; readonly message: string }
  | { readonly code: "ruling_option_text_required"; readonly message: string };

/**
 * The first answer-shape problem, in the plan's precedence order, or null.
 * 1. question-shaped (unless asQuestion is false);
 * 2. short or answer-shaped with no valid context;
 * 3. references an option with neither a valid context nor valid alternatives.
 */
export function rulingTextProblem(input: RulingTextInput): RulingTextProblem | null {
  const text = input.text;
  if (input.asQuestion !== false && isQuestionShaped(text)) {
    return { code: "ruling_text_question_shaped", message: "this reads as a question; record as a note or pass asQuestion: false" };
  }
  const hasContext = counts(input.context);
  if ((text.trim().length < SHORT_RULING_TEXT || isAnswerShaped(text)) && !hasContext) {
    return { code: "ruling_context_required", message: "ruling text is short or answer-shaped; pass context naming the question it answers" };
  }
  if (referencesOption(text) && !hasContext && !counts(input.alternatives)) {
    return { code: "ruling_option_text_required", message: "ruling text refers to an option or recommendation that is not recorded; pass context or alternatives naming what it refers to" };
  }
  return null;
}

/**
 * Throws the first answer-shape problem as an invalid_input refusal. The
 * refusal name leads the message because ErrorCode is a closed public set.
 */
export function checkRulingText(input: RulingTextInput): void {
  const problem = rulingTextProblem(input);
  if (problem !== null) throw new CliValidationError("invalid_input", `${problem.code}: ${problem.message}`);
}

// --- Plan 5b: overlap and relations. ---

/** A new ruling sharing this many scope tags with a binding one overlaps it. */
export const OVERLAP_TAG_THRESHOLD = 2;

/** What the caller says about the rulings the new one overlaps. At most one. */
export interface RelationInput {
  readonly supersedes?: string | null;
  readonly extends?: readonly string[];
  readonly unrelated?: boolean;
}

export type RelationChoice =
  | { readonly kind: "none" }
  | { readonly kind: "supersedes"; readonly id: string }
  | { readonly kind: "extends"; readonly ids: readonly string[] }
  | { readonly kind: "unrelated" };

/** The one relation named, or a ruling_relation_ambiguous refusal when more than one is. */
export function relationChoice(input: RelationInput): RelationChoice {
  const ext = [...new Set((input.extends ?? []).map((id) => id.trim()).filter((id) => id.length > 0))];
  const named: RelationChoice[] = [];
  if (input.supersedes !== undefined && input.supersedes !== null) named.push({ kind: "supersedes", id: input.supersedes });
  if (ext.length > 0) named.push({ kind: "extends", ids: ext });
  if (input.unrelated === true) named.push({ kind: "unrelated" });
  if (named.length > 1) {
    throw new CliValidationError(
      "invalid_input",
      `ruling_relation_ambiguous: name at most one of supersedes, extends and unrelated (got ${named.map((n) => n.kind).join(", ")})`,
    );
  }
  return named[0] ?? { kind: "none" };
}

/** The relation a stored proposal carries, read back by field presence (plan 5d). */
export function storedRelation(r: Ruling): RelationChoice {
  return relationChoice({
    supersedes: r.proposesToSupersede ?? null,
    extends: r.extends,
    unrelated: r.unrelatedTo !== undefined,
  });
}

/** True when a scan cannot be trusted to show every ruling (pen minor 1). */
export function scanIncomplete(ctx: CitationResolutionContext): boolean {
  return ctx.scanCompleteness !== "complete" || ctx.unavailableIds.size > 0 || ctx.hasUnrecoverableEntries;
}

export type RootView =
  | { readonly kind: "none" }
  | { readonly kind: "unreadable"; readonly reason: string }
  | { readonly kind: "board"; readonly ctx: CitationResolutionContext };

/** The root board as the overlap gate sees it: a board whose scan is not whole is unreadable. */
export function rootViewOf(upward: UpwardBoard | undefined): RootView {
  if (upward === undefined) return { kind: "none" };
  if (upward.kind === "unreadable") return { kind: "unreadable", reason: upward.reason };
  if (scanIncomplete(upward.ctx)) return { kind: "unreadable", reason: "its ruling ledger has unreadable entries" };
  return { kind: "board", ctx: upward.ctx };
}

export interface OverlapCandidate {
  readonly id: string;
  readonly origin: "local" | "root";
  readonly text: string;
}

export interface OverlapQuery {
  /** The new ruling's scope tags. */
  readonly tags: readonly string[];
  /** Ruling ids cited by the new ruling's items, read on the LOCAL board only. */
  readonly cited: ReadonlySet<string>;
  /** The ruling being written, never its own candidate. */
  readonly excludeId?: string;
}

function boardCandidates(q: OverlapQuery, ctx: CitationResolutionContext, origin: "local" | "root", opDate: string): OverlapCandidate[] {
  const tags = new Set(q.tags);
  const out: OverlapCandidate[] = [];
  for (const r of ctx.rulingsById.values()) {
    if (r.id === q.excludeId) continue;
    const lc = ctx.lifecycleById.get(r.id);
    if (lc === undefined || !isBinding(lc, endingOf(r, opDate))) continue;
    const shared = new Set(r.scopeTags.filter((t) => tags.has(t))).size;
    if (shared >= OVERLAP_TAG_THRESHOLD || q.cited.has(r.id)) out.push({ id: r.id, origin, text: r.text });
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Binding rulings the new one overlaps: local ones first, then the root board's. */
export function overlapCandidates(q: OverlapQuery, local: CitationResolutionContext, root: RootView, opDate: string): OverlapCandidate[] {
  const out = boardCandidates(q, local, "local", opDate);
  if (root.kind === "board") out.push(...boardCandidates(q, root.ctx, "root", opDate));
  return out;
}

function candidateLine(c: OverlapCandidate): string {
  const line = `${c.id} (${c.origin}): ${c.text.length > 60 ? `${c.text.slice(0, 60)}...` : c.text}`;
  return c.origin === "root" ? `${line}; this rule lives on the root board; supersede or extend it there, or pass unrelated: true` : line;
}

/** Pen minor 1: a configured root that cannot be read wholly refuses, unless the caller chose unrelated. */
export function checkRootScan(choice: RelationChoice, root: RootView): void {
  if (choice.kind !== "unrelated" && root.kind === "unreadable") {
    throw new CliValidationError(
      "conflict",
      `ruling_root_scan_incomplete: the root board cannot be read (${root.reason}); fix it or pass unrelated: true`,
    );
  }
}

/**
 * Plan 5b. Refuses an unreadable local scan or root board unless the caller
 * chose unrelated, and refuses overlap with no relation named. Returns the
 * candidates seen, which unrelated and a proposal's reviewedCandidates record.
 */
export function checkRelations(
  choice: RelationChoice,
  q: OverlapQuery,
  local: CitationResolutionContext,
  root: RootView,
  opDate: string,
): OverlapCandidate[] {
  if (choice.kind !== "unrelated" && scanIncomplete(local)) {
    const ids = [...local.unavailableIds].sort();
    throw new CliValidationError(
      "conflict",
      `ruling_scan_incomplete: overlap cannot be decided while a ruling is unreadable${ids.length > 0 ? ` (${ids.join(", ")})` : ""}; fix it or pass unrelated: true`,
    );
  }
  checkRootScan(choice, root);
  const candidates = overlapCandidates(q, local, root, opDate);
  if (choice.kind === "none" && candidates.length > 0) {
    throw new CliValidationError(
      "conflict",
      `ruling_overlap_unresolved: this ruling overlaps ${candidates.length === 1 ? "a binding ruling" : "binding rulings"}; pass supersedes, extends or unrelated: true. ${candidates.map(candidateLine).join(" | ")}`,
    );
  }
  return candidates;
}

/**
 * Plan 5b graph checks on fresh state. supersedes must be local and pass the
 * existing candidate-graph rules; each extends target must be local and
 * effectively accepted (an ended ruling still is, pen minor 3).
 */
export function checkGraph(
  choice: RelationChoice,
  newId: string,
  local: CitationResolutionContext,
  root: RootView,
  options: { readonly branch?: boolean } = {},
): void {
  const onRoot = (id: string): boolean => root.kind === "board" && root.ctx.rulingsById.has(id);
  if (choice.kind === "supersedes") {
    if (!local.rulingsById.has(choice.id) && onRoot(choice.id)) {
      throw new CliValidationError("invalid_input", `ruling_supersedes_invalid: ${choice.id} lives on the root board; supersedes is local-only`);
    }
    if (scanIncomplete(local)) {
      throw new CliValidationError("conflict", "ruling_scan_incomplete: the ruling ledger is unverifiable (an unreadable ruling or incomplete scan); fix it before writing a supersedes edge");
    }
    const refusal = validateSupersedeCandidate([...local.rulingsById.values()], newId, choice.id, options);
    if (refusal) throw new CliValidationError("invalid_input", `ruling_supersedes_invalid: cannot supersede ${choice.id}: ${refusal.detail}`);
    return;
  }
  if (choice.kind === "extends") {
    for (const id of choice.ids) {
      const target = local.rulingsById.get(id);
      if (target === undefined) {
        throw new CliValidationError(
          "invalid_input",
          `ruling_extends_invalid: ${id} ${onRoot(id) ? "lives on the root board; extends is local-only" : "does not exist"}`,
        );
      }
      const lc = local.lifecycleById.get(id);
      if (lc === undefined || !isEffectivelyAccepted(lc)) {
        throw new CliValidationError("invalid_input", `ruling_extends_invalid: ${id} is ${lc ?? "unreadable"}, not an accepted ruling`);
      }
    }
  }
}
