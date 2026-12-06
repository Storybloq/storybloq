import { createHash } from "node:crypto";
import { RulingSchema, type Ruling, type RulingAcceptance, type RulingAttribution } from "../models/ruling.js";
import type { OwnerTaskLike } from "../models/types.js";

/**
 * T-522: the proposal lifecycle, DERIVED at read time from a record's shape.
 *
 * Nothing here is stored. A record stores at most a `status` and the
 * evidence around it (`acceptance`, `withdrawal`); what the record IS to a
 * reader -- binding, pending, dead, or untrustworthy -- is classified here
 * from that evidence every time, so an edit that invalidates the evidence
 * demotes the record on the next read rather than being trusted because a
 * status field still says "accepted".
 *
 * The seven lifecycles:
 *   proposed        status proposed, no supersedes edge; binds nothing.
 *   withdrawn       status withdrawn, no supersedes edge; binds nothing.
 *   accepted        status accepted with acceptance evidence whose digest
 *                   matches the payload and whose edge matches the request.
 *   accepted-legacy no status at all: a 1.15 record, accepted by shape. No
 *                   digest is ever computed or expected for it.
 *   superseded      effectively accepted, with an authoritative successor.
 *   quarantined     claims a state its evidence does not support. Stays in
 *                   the loaded set (it is a real file a reader must see) but
 *                   binds nothing and its edges are UNCERTAIN, never
 *                   authoritative.
 *   conflicted      carries merge `_conflicts`; nothing about it is settled.
 *
 * "Effectively accepted" (accepted, accepted-legacy, superseded) is the set
 * whose `supersedes` edges the successor index trusts and whose citation
 * resolves to a ruling that binds.
 */
export type RulingLifecycle =
  | "proposed"
  | "withdrawn"
  | "accepted"
  | "accepted-legacy"
  | "superseded"
  | "quarantined"
  | "conflicted";

export type LifecycleReasonCode =
  | "ruling_proposed_with_supersedes"
  | "ruling_status_without_acceptance"
  | "ruling_acceptance_digest_mismatch"
  | "ruling_acceptance_edge_mismatch";

export interface LifecycleReason {
  readonly code: LifecycleReasonCode;
  readonly detail: string;
}

export interface LifecycleClassification {
  /** The base lifecycle: never `superseded`, which needs the successor index (`lifecycleOf`). */
  readonly lifecycle: Exclude<RulingLifecycle, "superseded">;
  readonly reasons: readonly LifecycleReason[];
}

function sortedUnique(values: readonly string[] | undefined): string[] {
  return [...new Set(values ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * The digest an acceptance binds to: sha256 over a canonical projection of
 * the decision itself. Strings are verbatim (a trailing space is a different
 * ruling); list fields are sorted and deduplicated by code point; absent,
 * null and empty collapse together for the edge and the item list. The
 * projection is the SAME for a proposal and for its accepted form, so the
 * digest recorded at acceptance can be recomputed from the record forever
 * after. Narrative, dates and recorder identity are deliberately outside it:
 * they describe the decision, they are not the decision.
 */
export function payloadDigest(ruling: Pick<Ruling, "text" | "attribution" | "scopeTags" | "proposesToSupersede" | "proposedFor" | "proposedAnswers">): string {
  const projection: unknown[] = [
    ruling.text,
    ruling.attribution,
    sortedUnique(ruling.scopeTags),
    ruling.proposesToSupersede ?? null,
    sortedUnique(ruling.proposedFor),
  ];
  // ISS-1436: appended only when present, so every digest without answers is unchanged.
  if (ruling.proposedAnswers !== undefined && ruling.proposedAnswers.length > 0) {
    projection.push(
      [...ruling.proposedAnswers]
        .map((a) => [a.id, a.generation, a.revision, a.digest, a.artifactRef ?? null])
        .sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : 1)),
    );
  }
  return createHash("sha256").update(JSON.stringify(projection)).digest("hex");
}

function hasConflictEntries(ruling: Ruling): boolean {
  const conflicts = (ruling as Record<string, unknown>)._conflicts;
  return Array.isArray(conflicts) && conflicts.length > 0;
}

export function classifyLifecycle(ruling: Ruling): LifecycleClassification {
  if (hasConflictEntries(ruling)) return { lifecycle: "conflicted", reasons: [] };
  const status = ruling.status;
  if (status === undefined) return { lifecycle: "accepted-legacy", reasons: [] };

  const reasons: LifecycleReason[] = [];
  if (status === "proposed" || status === "withdrawn") {
    if (ruling.supersedes) {
      reasons.push({
        code: "ruling_proposed_with_supersedes",
        detail: `${ruling.id} is ${status} but carries supersedes ${ruling.supersedes}; only accept may write that edge`,
      });
      return { lifecycle: "quarantined", reasons };
    }
    return { lifecycle: status, reasons };
  }

  // status === "accepted"
  if (!ruling.acceptance) {
    reasons.push({
      code: "ruling_status_without_acceptance",
      detail: `${ruling.id} claims status accepted with no acceptance record`,
    });
    return { lifecycle: "quarantined", reasons };
  }
  const expected = payloadDigest(ruling);
  if (ruling.acceptance.payloadDigest !== expected) {
    reasons.push({
      code: "ruling_acceptance_digest_mismatch",
      detail: `${ruling.id} was edited after acceptance: payload digest ${expected} does not match the accepted ${ruling.acceptance.payloadDigest}`,
    });
  }
  if ((ruling.supersedes ?? null) !== (ruling.proposesToSupersede ?? null)) {
    reasons.push({
      code: "ruling_acceptance_edge_mismatch",
      detail: `${ruling.id} supersedes ${ruling.supersedes ?? "nothing"} but its accepted proposal named ${ruling.proposesToSupersede ?? "nothing"}`,
    });
  }
  return reasons.length > 0 ? { lifecycle: "quarantined", reasons } : { lifecycle: "accepted", reasons };
}

export function isEffectivelyAccepted(lifecycle: RulingLifecycle): boolean {
  return lifecycle === "accepted" || lifecycle === "accepted-legacy" || lifecycle === "superseded";
}

/**
 * True for a record that CLAIMS to be accepted, whether or not the claim
 * holds: it is the population whose edges must be treated as uncertain when
 * the claim fails, because a reader cannot tell a forged edge from an edge
 * whose evidence was damaged after the fact.
 */
export function claimsAcceptance(ruling: Ruling): boolean {
  return ruling.status === undefined || ruling.status === "accepted";
}

/**
 * The alternatives a conflicted record carries: the record's own body and
 * every `ours`/`theirs` side that parses as a ruling. Each is classified on
 * its own so a conflict between two acceptance claims taints both edges,
 * while a conflict between two malformed proposals taints nothing.
 */
export function conflictAlternatives(ruling: Ruling): Ruling[] {
  const { _conflicts, ...body } = ruling as Ruling & { _conflicts?: unknown };
  const out: Ruling[] = [];
  const own = RulingSchema.safeParse(body);
  if (own.success) out.push(own.data);
  if (!Array.isArray(_conflicts)) return out;
  // Field-level entries (the merge driver's coupled `lifecycle` group writes
  // one per member) describe each side by its member VALUES: a side is the
  // kept body with that side's values applied, an absent value deleting the
  // key. Entity-level entries (delete-edit) carry whole snapshots.
  const sides: Record<"ours" | "theirs", Record<string, unknown>> = { ours: { ...body }, theirs: { ...body } };
  let fieldLevel = false;
  for (const entry of _conflicts) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const field = typeof e.field === "string" ? e.field : typeof e.fieldPath === "string" && e.fieldPath.startsWith("/") ? e.fieldPath.slice(1) : "";
    if (field === "" || field === "_entity") {
      for (const side of ["ours", "theirs"] as const) {
        const alt = e[side];
        if (typeof alt !== "object" || alt === null || Array.isArray(alt)) continue;
        const parsed = RulingSchema.safeParse({ ...(alt as Record<string, unknown>), _conflicts: undefined });
        if (parsed.success) out.push(parsed.data);
      }
      continue;
    }
    if (field === "_conflicts" || field.includes("/")) continue;
    fieldLevel = true;
    for (const side of ["ours", "theirs"] as const) {
      if (e[side] === undefined) delete sides[side][field];
      else sides[side][field] = e[side];
    }
  }
  if (fieldLevel) {
    for (const side of ["ours", "theirs"] as const) {
      const parsed = RulingSchema.safeParse(sides[side]);
      if (parsed.success) out.push(parsed.data);
    }
  }
  return out;
}

/** The full lifecycle, `superseded` included, given an index whose authoritative successors are known. */
export function lifecycleOf(
  ruling: Ruling,
  index: { readonly successorsByTarget: ReadonlyMap<string, readonly string[]> },
): RulingLifecycle {
  const base = classifyLifecycle(ruling).lifecycle;
  if (!isEffectivelyAccepted(base)) return base;
  return (index.successorsByTarget.get(ruling.id)?.length ?? 0) > 0 ? "superseded" : base;
}

/** Proposals (lifecycle exactly `proposed`) that name `itemId` in `proposedFor`. */
export function proposalsFor(rulings: readonly Ruling[], itemId: string): Ruling[] {
  return rulings.filter((r) => classifyLifecycle(r).lifecycle === "proposed" && (r.proposedFor ?? []).includes(itemId));
}

/** Proposals (lifecycle exactly `proposed`) whose `proposesToSupersede` names `targetId`. */
export function proposalsAgainst(rulings: readonly Ruling[], targetId: string): Ruling[] {
  return rulings.filter((r) => classifyLifecycle(r).lifecycle === "proposed" && r.proposesToSupersede === targetId);
}

/**
 * T-522: the acceptance record a writer attaches when it records an accepted
 * ruling (`create`, `supersede`, `accept`). The digest is computed from the
 * record it is attached to, so an acceptance can never be minted for a payload
 * other than the one on disk at write time.
 */
export function makeAcceptance(
  ruling: Pick<Ruling, "text" | "attribution" | "scopeTags" | "proposesToSupersede" | "proposedFor">,
  by: { readonly attribution: RulingAttribution; readonly recordedBy: OwnerTaskLike; readonly date: string },
  createdAt: string = new Date().toISOString(),
): RulingAcceptance {
  return {
    attribution: by.attribution,
    recordedBy: by.recordedBy,
    date: by.date,
    createdAt,
    payloadDigest: payloadDigest(ruling),
  };
}

// --- T-567: endings. Derived at read time, like everything above. ---

/**
 * The operation date: ONE UTC calendar day, captured once per operation and
 * passed down, so a call that straddles midnight cannot call a ruling expired
 * in one place and current in another. Compared as YYYY-MM-DD strings.
 */
export function todayUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * Why a still-accepted ruling no longer binds. `recorded` is the stored
 * `ending` object, verbatim. `date` is DERIVED from `expiresOn` alone and
 * carries nothing else: no reason or recorder is invented for it.
 */
export type EndingView =
  | {
      readonly source: "recorded";
      readonly kind: "spent" | "expired";
      readonly reason: string;
      readonly date: string;
      readonly recordedBy: OwnerTaskLike;
      readonly createdAt: string | null;
    }
  | { readonly source: "date"; readonly kind: "expired"; readonly expiresOn: string };

/**
 * The ending a record carries on `opDate`, or null. Reads the record's own
 * fields only; whether the ending MATTERS is the caller's question (a
 * superseded record keeps its evidence, but "superseded" already says why it
 * stopped binding). A recorded ending wins over a derived one.
 */
export function endingOf(ruling: Ruling, opDate: string): EndingView | null {
  const e = ruling.ending;
  if (e) return { source: "recorded", kind: e.kind, reason: e.reason, date: e.date, recordedBy: e.recordedBy, createdAt: e.createdAt ?? null };
  if (ruling.expiresOn !== undefined && ruling.expiresOn < opDate) return { source: "date", kind: "expired", expiresOn: ruling.expiresOn };
  return null;
}

/** What a CLI or MCP reader is told a ruling is. Never projected: the Mac decoder knows only RulingLifecycle. */
export type RulingDisplayState = RulingLifecycle | "spent" | "expired";

/** Binding lifecycles (accepted, accepted-legacy) with an ending display as the ending's kind; everything else as itself. */
export function displayStateOf(lifecycle: RulingLifecycle, ending: EndingView | null): RulingDisplayState {
  if ((lifecycle === "accepted" || lifecycle === "accepted-legacy") && ending !== null) return ending.kind;
  return lifecycle;
}

/** True when the ruling binds now: accepted or accepted-legacy, with no ending. */
export function isBinding(lifecycle: RulingLifecycle, ending: EndingView | null): boolean {
  return (lifecycle === "accepted" || lifecycle === "accepted-legacy") && ending === null;
}

/**
 * Is the stored ending EVIDENCE valid? Shape is the schema's job; this checks
 * that the record it sits on was accepted and that the ending does not
 * predate the acceptance. It deliberately ignores successors: a ruling that
 * was completed and later superseded keeps valid evidence (whether an ending
 * may be APPENDED now is a separate, write-time question).
 */
export function endingEvidenceProblems(ruling: Ruling): string[] {
  const e = ruling.ending;
  if (!e) return [];
  const problems: string[] = [];
  const base = classifyLifecycle(ruling).lifecycle;
  if (base !== "accepted" && base !== "accepted-legacy" && base !== "conflicted") {
    problems.push(`${ruling.id} carries an ending (${e.kind}) but is ${base}; only an accepted ruling can end`);
  }
  const acceptedOn = ruling.acceptance?.date ?? ruling.date;
  if (e.date < acceptedOn) {
    problems.push(`${ruling.id}'s ending date ${e.date} is before it was accepted (${acceptedOn})`);
  }
  return problems;
}
