/**
 * ISS-1022: presence record parsing, transitions and serialization.
 *
 * Pure over its inputs -- no filesystem, no clock -- so every ordering and cap
 * property below is testable without a temp directory.
 *
 * ORDERING MODEL. A counter minted inside the write lock records
 * lock-acquisition order, not causal order, and the record cannot carry a
 * session incarnation that later events prove they belong to (hook payloads
 * carry `session_id` and nothing identifying WHICH start minted the current
 * record, and SessionStart cannot inject anything into the parent process).
 * So ordering has exactly one sound source: Claude Code's own event
 * sequencing. Every presence hook is registered SYNCHRONOUSLY, which is how
 * that sequencing is inherited. `SessionStart` is therefore an ordered
 * generation transition rather than a claim later payloads verify.
 *
 * `closedToolIds` is belt and braces on top of that, and its guarantee is
 * BOUNDED, not absolute: it holds the most recent MAX_CLOSED_TOOL_IDS closures,
 * so a straggler `PreToolUse` whose id was evicted by that many subsequent
 * closures WOULD reopen its tool. Making that impossible needs a no-false-
 * negative structure (a per-generation Bloom filter), and it is not worth the
 * bytes: reaching the eviction window requires an ordering violation of exactly
 * the kind synchronous registration already prevents, and the cost of the
 * residual case is one stale row that the next `Stop` clears. The bound is
 * pinned by test rather than left to be rediscovered.
 */

import {
  MAX_AGENT_IDS,
  MAX_ARRANGEMENT_PRESENCE_ENTRIES,
  MAX_CLIENT_TASK_ID_BYTES,
  MAX_CLOSED_TOOL_IDS,
  MAX_GATE_NAME_BYTES,
  MAX_ID_BYTES,
  MAX_MILESTONE_KIND_BYTES,
  MAX_MILESTONE_NOTE_BYTES,
  MAX_OPEN_TOOLS,
  MAX_RECORD_BYTES,
  MAX_TARGET_BYTES,
  MAX_TOOL_NAME_BYTES,
  PRESENCE_SCHEMA_VERSION,
  SESSION_ID_PATTERN,
  type ArrangementPresenceEntry,
  type MilestoneReadEvent,
  type OwnerIdentity,
  type PresenceHookEvent,
  type PresenceOpenTool,
  type SessionPresence,
} from "./types.js";
import { capString } from "./redaction.js";
import { parseSessionIntel, shedDisplayText } from "./session-intel-fields.js";

export interface PresenceEventContext {
  readonly event: PresenceHookEvent;
  readonly sessionId: string;
  readonly nowIso: string;
  /** SessionStart `source` ("startup" | "resume" | "clear" | "compact" | "fork" | ...). */
  readonly source: string | null;
  readonly toolId: string | null;
  readonly toolName: string | null;
  readonly target: string | null;
  readonly agentId: string | null;
  readonly suppressed: boolean;
}

export function isValidSessionId(value: unknown): value is string {
  return typeof value === "string" && SESSION_ID_PATTERN.test(value);
}

/**
 * Lenient parse of an on-disk record. Anything structurally wrong yields null
 * (the caller then starts a fresh record); individual malformed ENTRIES inside
 * an otherwise valid record are dropped rather than failing the whole parse,
 * so one bad tool entry never erases a live session.
 */
export function parsePresenceRecord(text: string, sessionId: string): SessionPresence | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.sessionId !== sessionId) return null; // a record for someone else is not ours to merge

  const startedAt = isoOrNull(r.startedAt);
  if (startedAt === null) return null; // no anchor -- treat as absent

  const { entries: arrangementPresence, truncated: parseTruncated } = parseArrangementPresence(r.arrangementPresence);

  return {
    schemaVersion: PRESENCE_SCHEMA_VERSION,
    sessionId,
    generation: safeCount(r.generation, 0),
    startedAt,
    lastEventAt: isoOrNull(r.lastEventAt) ?? startedAt,
    source: capString(r.source, MAX_TOOL_NAME_BYTES),
    openTools: parseOpenTools(r.openTools),
    closedToolIds: parseIdList(r.closedToolIds, MAX_CLOSED_TOOL_IDS),
    agentIds: parseIdList(r.agentIds, MAX_AGENT_IDS),
    suppressed: r.suppressed === true,
    endedAt: isoOrNull(r.endedAt),
    // T-477: the SAME cap and per-string length limits apply on READ, not
    // only on write, so a hand-edited or pre-v4-shaped file cannot smuggle an
    // oversized value through parsing and back out through a later write.
    arrangementPresence,
    arrangementPresenceTruncated: r.arrangementPresenceTruncated === true || parseTruncated,
    milestone: parseMilestone(r.milestone),
    ownerIdentity: parseOwnerIdentity(r.ownerIdentity),
    sessionIntel: parseSessionIntel(r.sessionIntel),
  };
}

/**
 * Applies one hook event. `prev` is null for a record that does not exist yet
 * or could not be parsed.
 */
export function applyPresenceEvent(
  prev: SessionPresence | null,
  ctx: PresenceEventContext,
): SessionPresence {
  const base: SessionPresence = prev ?? {
    schemaVersion: PRESENCE_SCHEMA_VERSION,
    sessionId: ctx.sessionId,
    generation: 0,
    startedAt: ctx.nowIso,
    lastEventAt: ctx.nowIso,
    source: null,
    openTools: [],
    closedToolIds: [],
    agentIds: [],
    suppressed: false,
    endedAt: null,
    arrangementPresence: [],
    arrangementPresenceTruncated: false,
    milestone: null,
    ownerIdentity: null,
    sessionIntel: null,
  };

  // T-499: `sessionIntel` follows the T-477 rule with one exception --
  // preserved verbatim on every tool event, Stop, and EVERY SessionStart
  // source (compact and clear included: the heavy path's own hooks apply the
  // compaction and capture transitions, and a slim-hook clear here would race
  // them); cleared only on SessionEnd, with `endedAt`.

  // T-477's ONE canonical transition table for the four new fields (stated
  // here so no other section of this codebase restates it and drifts):
  //   - arrangementPresence / arrangementPresenceTruncated / ownerIdentity:
  //     preserved verbatim on EVERY hook-driven transition below, with no
  //     exceptions -- only the heavy path (status / milestone command) ever
  //     changes them, so none of the cases below assigns to them and the
  //     `{...base, ...}` spread carries them through unchanged.
  //   - milestone: preserved on PreToolUse, PostToolUse, Stop, and
  //     SessionStart with `source` in {resume, compact}; cleared to null on
  //     SessionStart with any other (including unknown/missing) `source`,
  //     and on SessionEnd (tombstoned, matching `endedAt`'s own semantics).
  const PRESERVE_MILESTONE_SOURCES = new Set(["resume", "compact"]);

  switch (ctx.event) {
    case "SessionStart":
      return {
        ...base,
        // `startedAt` survives resume/clear/compact: they continue the same
        // session, and the panel shows how long that session has been going.
        startedAt: base.startedAt,
        generation: base.generation + 1,
        source: ctx.source,
        lastEventAt: ctx.nowIso,
        openTools: [],
        closedToolIds: [],
        agentIds: [],
        suppressed: ctx.suppressed,
        // A start on a tombstoned record revives it. `/exit` then reopening the
        // same session id must not leave the row permanently hidden.
        endedAt: null,
        milestone: ctx.source && PRESERVE_MILESTONE_SOURCES.has(ctx.source) ? base.milestone : null,
      };

    case "PreToolUse": {
      const id = ctx.toolId;
      const tool = ctx.toolName;
      let openTools = base.openTools;
      if (tool && id !== null && !base.closedToolIds.includes(id) && !base.openTools.some((t) => t.id === id)) {
        const entry: PresenceOpenTool = {
          id,
          tool,
          target: ctx.target,
          startedAt: ctx.nowIso,
          agentId: ctx.agentId,
        };
        openTools = capTail([...base.openTools, entry], MAX_OPEN_TOOLS);
      }
      return {
        ...base,
        lastEventAt: ctx.nowIso,
        openTools,
        agentIds: ctx.agentId ? capTail(withUnique(base.agentIds, ctx.agentId), MAX_AGENT_IDS) : base.agentIds,
        suppressed: ctx.suppressed,
      };
    }

    case "PostToolUse": {
      const id = ctx.toolId;
      const closing = id !== null
        ? base.openTools.find((t) => t.id === id)
        // No `tool_use_id` from this client: close the OLDEST open call with the
        // same name. Correlation degrades under parallel same-tool calls; it
        // never closes a DIFFERENT tool.
        : base.openTools.find((t) => t.tool === ctx.toolName);
      const closedId = id ?? closing?.id ?? null;
      return {
        ...base,
        lastEventAt: ctx.nowIso,
        openTools: closing ? base.openTools.filter((t) => t !== closing) : base.openTools,
        // Recorded even when nothing was open, so a PreToolUse that arrives
        // after its PostToolUse cannot open a tool that already finished --
        // within the eviction window documented at the top of this file.
        closedToolIds: closedId
          ? capTail(withUnique(base.closedToolIds, closedId), MAX_CLOSED_TOOL_IDS)
          : base.closedToolIds,
        suppressed: ctx.suppressed,
      };
    }

    case "Stop":
      return {
        ...base,
        lastEventAt: ctx.nowIso,
        openTools: [],
        agentIds: [],
        suppressed: ctx.suppressed,
      };

    case "SessionEnd":
      return {
        ...base,
        lastEventAt: ctx.nowIso,
        openTools: [],
        agentIds: [],
        suppressed: ctx.suppressed,
        endedAt: ctx.nowIso,
        milestone: null,
        // ISS-1565: this clears the boundary cursor too, so a compaction that
        // no caller followed (mostly a `/compact` typed right before the end)
        // stays unrecorded. Only an automatic boundary counts for a forecast,
        // and after one of those the session goes on. If the session is
        // resumed, the first look finds the boundary in the last 4 MiB.
        sessionIntel: null,
      };
  }
}

/**
 * Serializes within MAX_RECORD_BYTES, shedding the least load-bearing state
 * first. Null means the record could not be made to fit and must not be
 * written -- the reader is bounded by the same number, so an oversized write
 * would produce a file nothing can read.
 *
 * The shedding ladder is LAST-RESORT defence, not a working path: the per-field
 * caps hold the worst case `applyPresenceEvent` can produce well under the
 * bound, and `parsePresenceRecord` re-applies those caps on read, so a corrupt
 * or hand-written file cannot reach it either. Both properties are pinned in
 * test/presence/presence-record.test.ts, because the ladder would otherwise rot
 * unnoticed behind the fact that nothing calls it.
 */
export function serializePresence(record: SessionPresence): string | null {
  let current = record;
  for (let step = 0; ; step++) {
    const text = JSON.stringify(current) + "\n";
    if (Buffer.byteLength(text, "utf-8") <= MAX_RECORD_BYTES) return text;
    const next = PRESENCE_SHED_STEPS[step];
    if (!next) return null;
    current = next(current);
  }
}

/**
 * The shedding ladder, in order, exported so the ORDER itself can be pinned.
 *
 * Ordered by how load-bearing each field is to a reader: closed ids are pure
 * ordering defence and nobody renders them; agent ids are a detail; targets are
 * nice to have; the open tools themselves are the only thing the panel actually
 * shows, so they go last and never entirely.
 */
export const PRESENCE_SHED_STEPS: ReadonlyArray<(r: SessionPresence) => SessionPresence> = [
  // ISS-1428 (pen ruling, record-ladder deviation): this ladder agrees with
  // the subtree's own (`SESSION_INTEL_SHED_STEPS`). Session intel's display
  // text goes first, since no decision reads it and every text that names it
  // has a true fallback. Then the panel state, which only the panel renders.
  // Then the transcript path, a hint with two fallbacks, and LAST the sample
  // the context notice is decided on. The capture, boundary, stamp, notice
  // and rule fields are never shed.
  (r) => (r.sessionIntel ? { ...r, sessionIntel: shedDisplayText(r.sessionIntel) } : r),
  (r) => ({ ...r, closedToolIds: r.closedToolIds.slice(-8) }),
  (r) => ({ ...r, agentIds: r.agentIds.slice(-4) }),
  (r) => ({ ...r, openTools: r.openTools.slice(-2).map((t) => ({ ...t, target: null })) }),
  (r) => ({ ...r, closedToolIds: [], agentIds: [], openTools: r.openTools.slice(-1) }),
  (r) => (r.sessionIntel ? { ...r, sessionIntel: { ...r.sessionIntel, transcriptPath: null } } : r),
  (r) => (r.sessionIntel ? { ...r, sessionIntel: { ...r.sessionIntel, lastSample: null } } : r),
];

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function isoOrNull(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 40) return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? value : null;
}

function safeCount(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1e9
    ? value
    : fallback;
}

function parseOpenTools(value: unknown): readonly PresenceOpenTool[] {
  if (!Array.isArray(value)) return [];
  const out: PresenceOpenTool[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const id = capString(e.id, MAX_ID_BYTES);
    const tool = capString(e.tool, MAX_TOOL_NAME_BYTES);
    const startedAt = isoOrNull(e.startedAt);
    if (!id || !tool || !startedAt) continue;
    if (out.some((t) => t.id === id)) continue;
    out.push({
      id,
      tool,
      target: capString(e.target, MAX_TARGET_BYTES),
      startedAt,
      agentId: capString(e.agentId, MAX_ID_BYTES),
    });
    if (out.length >= MAX_OPEN_TOOLS) break;
  }
  return out;
}

function parseIdList(value: unknown, cap: number): readonly string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const entry of value) {
    const id = capString(entry, MAX_ID_BYTES);
    if (!id || out.includes(id)) continue;
    out.push(id);
    if (out.length >= cap) break;
  }
  return out;
}

/** Keeps the most recent `max` entries; the oldest are the ones we can afford to forget. */
function capTail<T>(list: readonly T[], max: number): readonly T[] {
  return list.length <= max ? list : list.slice(list.length - max);
}

// ---------------------------------------------------------------------------
// T-477: arrangementPresence / milestone / ownerIdentity -- no Zod, matching
// this file's existing hand-rolled style, since it is on the slim binary's
// import graph.
// ---------------------------------------------------------------------------

const ARRANGEMENT_PRESENCE_ROLES = new Set(["pen", "worker"]);
const ARRANGEMENT_PRESENCE_LIFECYCLES = new Set(["active", "suspended"]);

function parseArrangementPresenceEntry(value: unknown): ArrangementPresenceEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  const arrangementId = capString(v.arrangementId, MAX_ID_BYTES);
  if (!arrangementId) return null;
  if (typeof v.role !== "string" || !ARRANGEMENT_PRESENCE_ROLES.has(v.role)) return null;
  if (typeof v.lifecycle !== "string" || !ARRANGEMENT_PRESENCE_LIFECYCLES.has(v.lifecycle)) return null;
  let supervising: { workerActive: boolean } | null = null;
  if (v.supervising && typeof v.supervising === "object" && !Array.isArray(v.supervising)) {
    const s = v.supervising as Record<string, unknown>;
    if (typeof s.workerActive === "boolean") supervising = { workerActive: s.workerActive };
  }
  return {
    arrangementId,
    role: v.role as "pen" | "worker",
    lifecycle: v.lifecycle as "active" | "suspended",
    supervising,
  };
}

/**
 * Applies `MAX_ARRANGEMENT_PRESENCE_ENTRIES` on READ too (not only on the
 * heavy path's write), so a hand-edited or pre-v4-shaped file cannot smuggle
 * an oversized array through parsing and back out through a later legitimate
 * write. A malformed individual entry is dropped, not fatal to the rest --
 * matching this file's existing per-entry-tolerant style (`parseOpenTools`).
 */
function parseArrangementPresence(value: unknown): { entries: readonly ArrangementPresenceEntry[]; truncated: boolean } {
  if (!Array.isArray(value)) return { entries: [], truncated: false };
  const out: ArrangementPresenceEntry[] = [];
  let truncated = false;
  for (const raw of value) {
    const entry = parseArrangementPresenceEntry(raw);
    if (!entry) continue;
    if (out.some((e) => e.arrangementId === entry.arrangementId && e.role === entry.role)) continue;
    if (out.length >= MAX_ARRANGEMENT_PRESENCE_ENTRIES) {
      truncated = true;
      continue;
    }
    out.push(entry);
  }
  return { entries: out, truncated };
}

/**
 * `clientTaskId` is an IDENTITY value, compared for EXACT equality by
 * `hasLivePresenceMatch` (core/presence-enrichment.ts) -- unlike every other
 * field this reader caps with `capString` (display text, safe to truncate),
 * silently truncating an oversized identity is unsafe: a corrupt or crafted
 * value whose first `MAX_CLIENT_TASK_ID_BYTES` bytes happen to equal a real
 * worker's identity anchor would decode into that VALID identity instead of
 * being refused, producing a false worker-liveness match. Reject an oversized
 * (or otherwise malformed) value outright instead of mutating it.
 */
function parseOwnerIdentity(value: unknown): OwnerIdentity | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.client !== "claude" && v.client !== "codex") return null;
  if (typeof v.clientTaskId !== "string" || v.clientTaskId.length === 0 || v.clientTaskId.includes("\0")) return null;
  if (Buffer.byteLength(v.clientTaskId, "utf-8") > MAX_CLIENT_TASK_ID_BYTES) return null;
  return { client: v.client, clientTaskId: v.clientTaskId };
}

/**
 * Hand-rolled, matching `parsePresenceRecord`'s existing style for every
 * other field: defensive `typeof`/property checks, `null` on anything
 * malformed, no schema library. This function -- not a Zod schema -- is what
 * keeps `presence/record.ts` on the slim binary's import graph; write-time
 * validation (the strict `MilestoneWriteSchema`) lives in the heavy CLI/MCP
 * command file instead, which already imports Zod freely.
 */
function parseMilestone(value: unknown): MilestoneReadEvent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.kind !== "string" || typeof v.at !== "string") return null;
  const kind = capString(v.kind, MAX_MILESTONE_KIND_BYTES);
  if (!kind) return null;
  const gateName = typeof v.gateName === "string" ? (capString(v.gateName, MAX_GATE_NAME_BYTES) ?? undefined) : undefined;
  const note = typeof v.note === "string" ? (capString(v.note, MAX_MILESTONE_NOTE_BYTES) ?? undefined) : undefined;
  return { kind, at: v.at, gateName, note };
}

function withUnique(list: readonly string[], value: string): readonly string[] {
  return list.includes(value) ? list : [...list, value];
}
