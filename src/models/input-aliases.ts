/**
 * ISS-1482: the one table of input aliases for ticket, issue, note and lesson
 * writes and list filters. Data only; src/core/input-aliases.ts applies it.
 *
 * Enum values are matched case-insensitively after trimming. The table is keyed
 * by entity, so a terminal alias lands on that entity's own terminal status:
 * `complete` never reaches an issue and `resolved` never a ticket. The stored
 * value is always canonical.
 */
import { ISSUE_SEVERITIES, ISSUE_STATUSES, LESSON_SOURCES, LESSON_STATUSES, NOTE_STATUSES, TICKET_STATUSES, TICKET_TYPES } from "./types.js";

export type AliasEntity = "ticket" | "issue" | "note" | "lesson";

export interface EnumField {
  readonly values: readonly string[];
  /** Lowercased alias to its canonical value. */
  readonly aliases: Readonly<Record<string, string>>;
}

const IN_PROGRESS = { "in_progress": "inprogress", "in-progress": "inprogress", "in progress": "inprogress", "wip": "inprogress" } as const;
const BACK_TO_OPEN = { "todo": "open", "new": "open" } as const;

export const ENUM_FIELDS: Readonly<Record<AliasEntity, Readonly<Record<string, EnumField>>>> = {
  ticket: {
    status: { values: TICKET_STATUSES, aliases: { ...IN_PROGRESS, ...BACK_TO_OPEN, "done": "complete", "closed": "complete", "resolved": "complete" } },
    type: { values: TICKET_TYPES, aliases: {} },
  },
  issue: {
    status: { values: ISSUE_STATUSES, aliases: { ...IN_PROGRESS, ...BACK_TO_OPEN, "done": "resolved", "closed": "resolved", "complete": "resolved" } },
    severity: { values: ISSUE_SEVERITIES, aliases: { "blocker": "critical", "blocking": "critical" } },
  },
  note: {
    status: { values: NOTE_STATUSES, aliases: {} },
  },
  lesson: {
    status: { values: LESSON_STATUSES, aliases: {} },
    source: { values: LESSON_SOURCES, aliases: {} },
  },
};

/** A field alias: `alias` is read as `canonical` on that entity's create and update. */
export const FIELD_ALIASES: Readonly<Record<"ticket" | "issue", { readonly alias: string; readonly canonical: string }>> = {
  issue: { alias: "description", canonical: "impact" },
  ticket: { alias: "impact", canonical: "description" },
};
