/**
 * ISS-1509 (B2): the project's duplicate policy, `recipeOverrides.duplicatePolicy`.
 * "advise" (the default) keeps plan A: possible duplicates are reported after a
 * create. "refuse" refuses a create whose likely duplicate is open, for every
 * caller. Any other stored value reads as "advise" with a note, never a throw,
 * so an older or hand-edited config fails open to today's behaviour.
 */
export type DuplicatePolicy = "advise" | "refuse";

export interface DuplicatePolicyReading {
  readonly policy: DuplicatePolicy;
  /** Present when a stored value was ignored. */
  readonly note?: string;
}

export function duplicatePolicyOf(config: unknown): DuplicatePolicyReading {
  const overrides = config !== null && typeof config === "object"
    ? (config as { recipeOverrides?: unknown }).recipeOverrides
    : undefined;
  const raw = overrides !== null && typeof overrides === "object"
    ? (overrides as { duplicatePolicy?: unknown }).duplicatePolicy
    : undefined;
  if (raw === undefined || raw === "advise") return { policy: "advise" };
  if (raw === "refuse") return { policy: "refuse" };
  return { policy: "advise", note: "recipeOverrides.duplicatePolicy ignored (not \"advise\" or \"refuse\"); advise is used" };
}

/** The status line shown while the policy is refuse, so a lost setting is noticed. */
export const DUPLICATE_POLICY_STATUS_LINE =
  "Duplicate policy: refuse (likely-duplicate creates are refused; to set it again: storybloq config set-overrides --json '{\"duplicatePolicy\":\"refuse\"}')";
