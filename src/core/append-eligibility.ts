/**
 * ISS-1509 (B2, commit 1): whether an `issue append` can write, as pure,
 * read-only checks. `handleIssueAppend` runs them in its order, with replay
 * between them, and the B2 duplicate refusal composes the same checks to offer
 * only append commands that will succeed:
 *
 *   1. before replay: a non-blank finding, then an array (or absent) container;
 *   2. replay (the caller's: an identical request already held succeeds);
 *   3. a new entry: open status, the finding and location limits, the entry
 *      count, then the constructed entry itself.
 */
import { ADDENDA_LIMIT, AddendumSchema, type AddendaView } from "./addenda.js";
import { normalizeLocation } from "./issue-match.js";
import { shellArg } from "./shell-arg.js";

/** The characters an appended finding may hold. */
export const APPEND_FINDING_CHARS = 4000;
/** The distinct normalised locations one append may carry. */
export const APPEND_LOCATIONS = 20;

export interface AppendRefusal {
  readonly code: "invalid_input" | "conflict";
  readonly message: string;
}

/** The append's locations: normalised, non-empty, distinct, sorted. */
export function appendLocations(raw: readonly string[] | undefined): string[] {
  return [...new Set((raw ?? []).map(normalizeLocation).filter((l) => l.length > 0))].sort();
}

/** Check 1a, before any lookup: the finding has text. */
export function appendFindingRefusal(finding: string): AppendRefusal | null {
  return finding.trim().length === 0 ? { code: "invalid_input", message: "The finding is empty." } : null;
}

/** Check 1b, before replay: the issue's addenda can be appended to at all. */
export function appendContainerRefusal(view: AddendaView, shown: string): AppendRefusal | null {
  return view.container === "malformed"
    ? { code: "invalid_input", message: `Issue ${shown}: addenda is not an array; repair it with "storybloq issue meta unset ${shellArg(shown)} addenda" first` }
    : null;
}

/**
 * Check 3, after replay: a NEW entry may be written. `entry` is the entry the
 * append would store; omit it to check everything but the entry itself.
 */
export function appendNewEntryRefusal(
  issue: { readonly status: string },
  view: AddendaView,
  shown: string,
  finding: string,
  locations: readonly string[],
  entry?: unknown,
): AppendRefusal | null {
  if (issue.status === "resolved") {
    return {
      code: "conflict",
      message: `Issue ${shown} is resolved; nothing written. Reopen it ("storybloq issue update ${shellArg(shown)} --status open") or file a new issue ("storybloq issue create --title <title> --severity <severity> --impact <finding>"; append has no title or severity; if this project refuses possible duplicates, add --force-new).`,
    };
  }
  if (finding.length > APPEND_FINDING_CHARS) {
    return { code: "invalid_input", message: `The finding is ${finding.length} characters; the limit is ${APPEND_FINDING_CHARS}.` };
  }
  if (locations.length > APPEND_LOCATIONS) {
    return { code: "invalid_input", message: `${locations.length} locations; the limit is ${APPEND_LOCATIONS}.` };
  }
  if (view.total >= ADDENDA_LIMIT) {
    return { code: "invalid_input", message: `Issue ${shown} holds ${view.total} addenda, the limit is ${ADDENDA_LIMIT}; file a new issue instead.` };
  }
  if (entry !== undefined) {
    // The entry must be one readers accept, or it would vanish from get and
    // matching and its retry would append again instead of replaying.
    const checked = AddendumSchema.safeParse(entry);
    if (!checked.success) {
      const member = checked.error.issues[0]?.path.join(".") || "entry";
      return { code: "invalid_input", message: `The append makes an invalid entry (${member}); keys are 1 to 128 of A-Z a-z 0-9 . _ : -. Nothing written.` };
    }
  }
  return null;
}
