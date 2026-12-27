/**
 * ISS-1541: when a session has disproven a forecast. Pure, no file access.
 *
 * A forecast of where auto-compaction fires is disproven once the session has
 * counted more tokens than it, by more than one turn's growth (the jump
 * allowance). `below` is the largest such count minus its allowance in the
 * span since the last compaction: a ceiling strictly under it is not reported
 * as a fact any more. It never goes down in a span, so neither a later, larger
 * allowance nor a lower count revives a forecast.
 */

import type { Epoch, SessionIntelDisproof } from "../../presence/session-intel-fields.js";
import { ledgerModel } from "./boundary-ledger.js";
import type { ScanResult } from "./types.js";

/**
 * What the current count alone proves: the count minus the allowance, from an
 * authoritative scan and from a record written after the record's epoch. The
 * scan's high-water mark is not used: it can be stale, or leave the tail.
 */
export function countEvidence(
  scan: Pick<ScanResult, "contextTokens" | "lastAssistantAt"> & { readonly observation: { readonly authoritative: boolean } },
  allowance: number,
  epoch: Epoch | null,
): number | null {
  if (scan.contextTokens === null || !scan.observation.authoritative) return null;
  if (epoch !== null && epoch.kind !== "unobserved") {
    const counted = scan.lastAssistantAt === null ? NaN : Date.parse(scan.lastAssistantAt);
    if (!(counted > Date.parse(epoch.at))) return null;
  }
  const proven = scan.contextTokens - allowance;
  return proven > 0 ? proven : null;
}

export interface DisproofStanding {
  /** A ceiling strictly under this is disproven for the current sample. */
  readonly threshold: number | null;
  /** What the record keeps after this sample. `disproved` says whether the threshold disproved an eligible source. */
  readonly keep: (disproved: boolean) => SessionIntelDisproof | null;
}

/**
 * The stored disproof read by a sample counted under `sampleModel`.
 *
 *   same model, or both unknown   applied and raised;
 *   known / unknown               applied, together with what this count proves
 *                                 itself, but never raised or relabelled: a
 *                                 missing field does not say the model changed;
 *   unknown / known, or another   dropped: it was proven against another
 *   known model                   cohort, so this count proves what it proves.
 *
 * A record without a disproof gets one only when an eligible source is
 * disproven.
 */
export function disproofStanding(stored: SessionIntelDisproof | null, evidence: number | null, sampleModel: string | null): DisproofStanding {
  const model = ledgerModel(sampleModel);
  const same = stored !== null && stored.model === model;
  if (stored !== null && (same || model === null)) {
    const threshold = Math.max(stored.below, evidence ?? 0);
    return { threshold, keep: () => (same && threshold > stored.below ? { below: threshold, model } : stored) };
  }
  return { threshold: evidence, keep: (disproved) => (disproved && evidence !== null ? { below: evidence, model } : null) };
}
