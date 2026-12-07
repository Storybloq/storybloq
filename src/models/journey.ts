import { z } from "zod";
import { JOURNEY_CANONICAL_ID_REGEX } from "./types.js";

/**
 * T-572 first slice: a journey, the owner's unit of a feature, over tickets.
 * Hash-only id, no display id. `children` holds STABLE ticket ids (the
 * ticket's canonical `id` field) and is the single canonical side of the
 * membership: tickets never store a journey link. Passthrough, so fields a
 * later release adds survive this one.
 */
export const JOURNEY_SCOPES = ["release", "after", "not-in"] as const;
export type JourneyScope = (typeof JOURNEY_SCOPES)[number];
export const JOURNEY_NOTES_MAX_BYTES = 2000;

export const JourneySchema = z
  .object({
    id: z.string().regex(JOURNEY_CANONICAL_ID_REGEX),
    title: z.string(),
    scope: z.enum(JOURNEY_SCOPES),
    children: z.array(z.string()),
    notes: z.string().optional(),
    createdDate: z.string(),
    lifecycle: z.enum(["active", "archived", "deleted"]).optional(),
  })
  .passthrough();

export type Journey = z.infer<typeof JourneySchema>;
