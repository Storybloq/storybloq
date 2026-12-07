import { z } from "zod";
import {
  TICKET_STATUSES,
  TICKET_TYPES,
  LIFECYCLE_VALUES,
  DateSchema,
  TimestampSchema,
  TicketIdSchema,
  ConflictEntrySchema,
  ClaimSchema,
  EarmarkSchema,
  CROCKFORD_CLASS,
  RulingIdSchema,
} from "./types.js";

// ISS-703: canonical-ID char class derived from the single CROCKFORD_CLASS source.
export const CROSS_NODE_REF_REGEX = new RegExp(`^[a-z][a-z0-9_-]{0,63}:(T-\\d+[a-z]?|t-${CROCKFORD_CLASS}{16}|ISS-\\d+|i-${CROCKFORD_CLASS}{16})$`);
export const CROSS_NODE_REF_CAPTURE_REGEX = new RegExp(`^([a-z][a-z0-9_-]{0,63}):(T-\\d+[a-z]?|t-${CROCKFORD_CLASS}{16}|ISS-\\d+|i-${CROCKFORD_CLASS}{16})$`);

export const TicketSchema = z
  .object({
    id: TicketIdSchema,
    title: z.string().min(1),
    description: z.string(),
    type: z.enum(TICKET_TYPES),
    status: z.enum(TICKET_STATUSES),
    phase: z.string().nullable(),
    order: z.number().int(),
    createdDate: DateSchema,
    completedDate: DateSchema.nullable(),
    blockedBy: z.array(TicketIdSchema),
    parentTicket: TicketIdSchema.nullable().optional(),
    // Attribution fields -- unused in v1, baked in to avoid future migration
    createdBy: z.string().nullable().optional(),
    assignedTo: z.string().nullable().optional(),
    lastModifiedBy: z.string().nullable().optional(),
    updatedDate: DateSchema.nullable().optional(),
    updatedAt: TimestampSchema,
    // ISS-027: Autonomous session ownership -- set when ticket claimed as inprogress
    claimedBySession: z.string().nullable().optional(),
    crossNodeBlockedBy: z.array(z.string().regex(CROSS_NODE_REF_REGEX, "Cross-node ref must match node:ID format")).optional(),
    displayId: z.string().optional(),
    previousDisplayIds: z.array(z.string()).optional(),
    lifecycle: z.enum(LIFECYCLE_VALUES).optional(),
    rank: z.string().optional(),
    createdAt: z.string().optional(),
    deletedAt: z.string().optional(),
    deletedBy: z.string().optional(),
    _conflicts: z.array(ConflictEntrySchema).optional(),
    claim: ClaimSchema.optional(),
    // T-475: pick-exclusion state, distinct from claimedBySession/claim above
    // and from assignedTo (legacy free-text attribution) -- neither reads nor
    // writes either of those fields.
    earmark: EarmarkSchema.nullable().optional(),
    // T-476: rulings this ticket cites. Read integration resolves each id to
    // its CURRENT state at render time (src/core/ruling.ts) -- this array
    // never stores the ruling's text or a superseded/stale flag itself.
    citesRulings: z.array(RulingIdSchema).optional(),
    // T-537: owner checkpoint (this ticket IS one) and the checkpoint evidence
    // recorded when a dependent completed. Read leniently by
    // src/core/owner-checkpoint.ts: a value that does not parse is
    // unrecognized (it keeps the ticket loadable and never releases), and
    // JSON null counts as present, not absent.
    ownerCheckpoint: z.unknown().optional(),
    checkpointEvidence: z.unknown().optional(),
    // C-v4.1 3.3: proof receipts, read raw by src/core/receipts.ts. Any value
    // loads, so a malformed array never blocks the record.
    receipts: z.unknown().optional(),
    // T-486 U2: why a complete ticket was not delivered. Any value loads, as
    // on issues; core/resolution-kind.ts reads it through its view only.
    resolutionKind: z.unknown().optional(),
    /** T-568: one owner-facing sentence, no ids; stored leniently, classified on read (core/owner-fields). */
    ownerLine: z.unknown().optional(),
    // T-481: any value loads, so repair can unset an invalid one. Readers go
    // through effectivePriority / effectiveWaitingOn (src/models/types.ts);
    // writers that take a caller's value check it against the closed enums.
    priority: z.unknown().optional(),
    waitingOn: z.unknown().optional(),
  })
  .passthrough();

export type Ticket = z.infer<typeof TicketSchema>;
