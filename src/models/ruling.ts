import { z } from "zod";
import { DateSchema, TimestampSchema, RulingIdSchema, OwnerTaskLikeSchema } from "./types.js";

/**
 * T-476's exact three attribution values. `attribution` is a CLAIM asserted
 * by the recorder, never verified by storybloq -- see `recordedBy` below and
 * the anti-laundering caveat in `src/core/ruling.ts`'s module docblock.
 */
export const RULING_ATTRIBUTIONS = [
  "owner-direct",
  "owner-via-manager-with-owner-veto",
  "manager-delegated",
] as const;
export type RulingAttribution = (typeof RULING_ATTRIBUTIONS)[number];

/** T-522: stored status values. Absent means a 1.15 record: accepted by shape. */
export const RULING_STATUSES = ["proposed", "accepted", "withdrawn"] as const;

/**
 * T-522: WHO accepted, and a digest of WHAT was accepted. The digest is the
 * proof that the payload is the one the acceptor saw (`payloadDigest` in
 * `src/core/ruling-lifecycle.ts`); `attribution`/`recordedBy` are a CLAIM of
 * who ruled, exactly as on the record itself.
 */
export const RulingAcceptanceSchema = z
  .object({
    attribution: z.enum(RULING_ATTRIBUTIONS),
    recordedBy: OwnerTaskLikeSchema,
    date: DateSchema,
    createdAt: TimestampSchema,
    payloadDigest: z.string().regex(/^[0-9a-f]{64}$/, "payloadDigest must be a hex sha256"),
  })
  .passthrough();

export const RulingWithdrawalSchema = z
  .object({
    recordedBy: OwnerTaskLikeSchema,
    createdAt: TimestampSchema,
    reason: z.string().optional(),
  })
  .passthrough();

/** Free-text rationale around a ruling. Never part of the digest: it is commentary, not the decision. */
export const RulingNarrativeSchema = z
  .object({
    context: z.string().optional(),
    alternatives: z.string().optional(),
    consequences: z.string().optional(),
    reconsiderWhen: z.string().optional(),
  })
  .passthrough();

/**
 * T-567: the recorded end of a ruling that is still accepted but no longer
 * binds: `spent` (the decision did its job) or `expired` (its time ran out).
 * ONE unit: merged whole (field-classification.ts), never per member. Outside
 * the payload digest: an ending describes the decision's life, it is not the
 * decision.
 */
export const RULING_ENDING_KINDS = ["spent", "expired"] as const;
export type RulingEndingKind = (typeof RULING_ENDING_KINDS)[number];

export const RulingEndingSchema = z
  .object({
    kind: z.enum(RULING_ENDING_KINDS),
    reason: z.string().min(1, "An ending needs a reason"),
    date: DateSchema,
    recordedBy: OwnerTaskLikeSchema,
    createdAt: TimestampSchema,
  })
  .passthrough();

/**
 * A verbatim, attributed decision record with a supersedes-chain.
 *
 * `text` carries NO transform/trim -- verbatim means byte-verbatim, per the
 * ticket's own pitfall list: no markdown cleanup, no em-dash-policy edits
 * inside quoted text. `recordedBy` is WHO WROTE THIS RECORD (session/task
 * identity), independent of and never a substitute for `attribution` (the
 * claimed source of the ruling) -- this is what turns the two-key rule from
 * etiquette into checkable provenance without replacing the second key.
 *
 * `.passthrough()` matches every other T-47x model (`LessonSchema`,
 * `ArrangementSchema`): forward-compatible unknown fields survive a
 * parse/rewrite round trip.
 */
export const RulingSchema = z
  .object({
    id: RulingIdSchema,
    text: z.string().min(1, "Ruling text cannot be empty"),
    attribution: z.enum(RULING_ATTRIBUTIONS),
    recordedBy: OwnerTaskLikeSchema,
    date: DateSchema,
    scopeTags: z.array(z.string()).default([]),
    supersedes: RulingIdSchema.nullable(),
    createdAt: TimestampSchema,
    // T-522: the proposal lifecycle. Every field is OPTIONAL so a 1.15 record
    // (none of them present) parses byte-identically and classifies as
    // `accepted-legacy` -- no default is injected, because a default would
    // fabricate acceptance evidence for a record that never carried any.
    status: z.enum(RULING_STATUSES).optional(),
    /**
     * The edge a proposal ASKS for. Only `accept` copies it into
     * `supersedes`; a proposal's own `supersedes` must stay null, since the
     * 1.15 index reads `supersedes` unconditionally and would let a
     * hand-written proposal displace the ruling it merely proposes to
     * replace.
     */
    proposesToSupersede: RulingIdSchema.nullable().optional(),
    proposedFor: z.array(z.string()).optional(),
    /**
     * ISS-1436: checkpoints a proposal answers once it is accepted, each at
     * the state it was proposed against. Part of the revision digest when
     * present, so an accept binds the answers it reviewed; the accept
     * re-checks each state and refuses when one is stale.
     */
    proposedAnswers: z
      .array(z.object({ id: z.string(), generation: z.number().int(), revision: z.number().int(), digest: z.string(), artifactRef: z.string().optional() }))
      .optional(),
    narrative: RulingNarrativeSchema.optional(),
    acceptance: RulingAcceptanceSchema.optional(),
    withdrawal: RulingWithdrawalSchema.optional(),
    // T-567: additive, optional, and outside the payload digest. Each one is
    // commentary on the decision, so an older CLI's acceptance of a record
    // carrying them stays valid and theirs stays valid here.
    /** Earlier LOCAL rulings this one adds to; they still stand. `extendedBy` is derived. */
    extends: z.array(RulingIdSchema).optional(),
    /** Overlapping rulings the writer declared unrelated. Present (even empty) means the choice was made. */
    unrelatedTo: z.array(RulingIdSchema).optional(),
    /** Written by a gated propose: the overlap candidates it saw, whatever relation it chose. */
    reviewedCandidates: z.array(RulingIdSchema).optional(),
    /** The ruling stops binding after this date (derived expiry, compared as UTC YYYY-MM-DD). */
    expiresOn: DateSchema.optional(),
    /** Free text or an item id naming the condition that ends the ruling. Never evaluated. */
    expiresWhen: z.string().min(1).optional(),
    ending: RulingEndingSchema.optional(),
  })
  .passthrough();

export type RulingStatus = (typeof RULING_STATUSES)[number];
export type RulingAcceptance = z.infer<typeof RulingAcceptanceSchema>;
export type RulingEnding = z.infer<typeof RulingEndingSchema>;

export type Ruling = z.infer<typeof RulingSchema>;
