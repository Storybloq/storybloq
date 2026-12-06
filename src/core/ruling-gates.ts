/**
 * T-567 create-time gates. Pure validators: none of them reads the ledger or
 * writes anything. Each caller runs them inside its own lock, before any write.
 *
 * This file holds the answer-shape gate (plan 5a). A ruling is the owner's
 * answer recorded verbatim; a bare "yes" or "option B" means nothing to the
 * next reader unless the question it answers is recorded beside it.
 */
import { CliValidationError } from "../cli/helpers.js";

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
