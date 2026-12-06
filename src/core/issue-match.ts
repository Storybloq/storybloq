/**
 * ISS-1431 (plan A): possible duplicates for an issue about to be filed or
 * searched for. Pure and offline: no file reads, no embeddings. The rule was
 * measured on a copy of this board (plan A v2, section 1): a candidate is a
 * possible duplicate only when it shares a location or a component AND its
 * words overlap, so two unrelated defects in one file are never matched on
 * the file alone.
 */
import type { Issue } from "../models/issue.js";
import { ADDENDUM_TEXT_CHARS, addendaWindow, readAddenda } from "./addenda.js";

export interface IssueMatchQuery {
  readonly title?: string;
  readonly finding?: string;
  readonly locations?: readonly string[];
  readonly components?: readonly string[];
  /** The query's own canonical id, excluded from the candidates. */
  readonly selfId?: string;
}

export interface IssueMatch {
  readonly id: string;
  readonly displayId: string;
  readonly status: string;
  readonly title: string;
  readonly score: number;
  readonly sharedLocations: readonly string[];
  readonly sharedComponents: readonly string[];
  readonly titleOverlap: number;
  readonly bodyOverlap: number;
  /** ISS-1509: whether the best score came from the issue itself or from one of its addenda. */
  readonly matchedBy: "issue" | "addendum";
  readonly addendumId?: string;
  readonly addendumOverlap?: number;
}

/**
 * Counters for tests. `tokenised` counts candidates scored (ISS-1431's rows);
 * the rest count real helper calls made while a match runs (ISS-1509, ISS-1511):
 * `tokenCalls` for candidate text, `queryTokenCalls` for the query's own,
 * `normalizations` for normalizeLocation, `locationComparisons` for sameFile,
 * `addendaParsed` for AddendumSchema parses.
 */
export interface MatchProbe {
  tokenised: number;
  tokenCalls?: number;
  queryTokenCalls?: number;
  normalizations?: number;
  locationComparisons?: number;
  addendaParsed?: number;
}

let active: MatchProbe | undefined;
const bump = (k: "tokenCalls" | "normalizations" | "locationComparisons") => {
  if (active) active[k] = (active[k] ?? 0) + 1;
};

export const MATCH_LIMIT = 5;
export const RESOLVED_WINDOW_DAYS = 30;
const IMPACT_CHARS = 2000;
const TITLE_GATE = 0.25;
const BODY_GATE = 0.3;

const STOP_WORDS: ReadonlySet<string> = new Set(
  ("the and for with that this from into when not are was but its has have does any all one two only also then than " +
    "they them their there what which who will would can could should must may each every same other onto over under " +
    "after before still just like more most less very been being were about while where because yes per via out off " +
    "our you your").split(" "),
);

/** Lexical path normalisation; the file system is never read. */
export function normalizeLocation(raw: string): string {
  bump("normalizations");
  let p = raw.trim().replace(/^`+|`+$/g, "").replace(/\\/g, "/");
  p = p.replace(/^\.\//, "");
  p = p.split(/\s/)[0] ?? "";
  p = p.replace(/#.*$/, "");
  p = p.replace(/:\d+(-\d+)?(,\d+(-\d+)?)*$/, "");
  return p.replace(/\/+$/, "");
}

function normalizeLocations(raw: readonly string[] | undefined): string[] {
  return [...new Set((raw ?? []).map(normalizeLocation).filter((p) => p.length > 0))];
}

function normalizeComponents(raw: readonly string[] | undefined): string[] {
  return [...new Set((raw ?? []).map((c) => c.trim().toLowerCase()).filter((c) => c.length > 0))];
}

/** Same file: equal segments, or the shorter is a suffix of at least two segments. */
export function sameFile(a: string, b: string): boolean {
  bump("locationComparisons");
  const sa = a.split("/").filter(Boolean);
  const sb = b.split("/").filter(Boolean);
  if (sa.length === 0 || sb.length === 0) return false;
  const n = Math.min(sa.length, sb.length);
  if (sa.length !== sb.length && n < 2) return false;
  for (let i = 1; i <= n; i++) if (sa[sa.length - i] !== sb[sb.length - i]) return false;
  return true;
}

export function tokens(text: string): Set<string> {
  bump("tokenCalls");
  const out = new Set<string>();
  for (const t of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (t.length >= 3 && !/^\d+$/.test(t) && !STOP_WORDS.has(t)) out.add(t);
  }
  return out;
}

function jaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let both = 0;
  for (const t of a) if (b.has(t)) both++;
  return both / (a.size + b.size - both);
}

function dayNumber(date: string): number {
  return Math.floor(Date.parse(`${date.slice(0, 10)}T00:00:00Z`) / 86_400_000);
}

/** Open and in-progress issues, and issues resolved within the window, inclusive. */
export function isMatchCandidate(issue: Issue, opDate: string): boolean {
  if ((issue as { deletedAt?: unknown }).deletedAt !== undefined) return false;
  if (issue.status === "open" || issue.status === "inprogress") return true;
  if (issue.status !== "resolved" || !issue.resolvedDate) return false;
  const age = dayNumber(opDate) - dayNumber(issue.resolvedDate);
  return age >= 0 && age <= RESOLVED_WINDOW_DAYS;
}

/** Whether a query can match anything: a location or component, and words. */
export function matchQueryUsable(q: IssueMatchQuery): boolean {
  const anchored = normalizeLocations(q.locations).length > 0 || normalizeComponents(q.components).length > 0;
  return anchored && tokens(`${q.title ?? ""} ${q.finding ?? ""}`).size > 0;
}

function displayNumber(issue: Issue): number {
  const m = /^ISS-(\d+)/.exec(issue.displayId ?? issue.id);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

/**
 * The possible duplicates of a query among `issues`, best first, at most
 * MATCH_LIMIT. A candidate is scored only when it, or one of its newest
 * addenda, shares a location or component with the query; its title and
 * impact are tokenised at most once each, and each windowed addendum at most
 * once (ISS-1509). `probe` counts the work for tests.
 */
export function matchIssues(
  issues: readonly Issue[],
  q: IssueMatchQuery,
  opDate: string,
  probe?: MatchProbe,
): IssueMatch[] {
  const locs = normalizeLocations(q.locations);
  const comps = normalizeComponents(q.components);
  if (locs.length === 0 && comps.length === 0) return [];
  const qTitle = tokens(q.title ?? "");
  const qBody = tokens(`${q.title ?? ""} ${q.finding ?? ""}`);
  if (probe) probe.queryTokenCalls = (probe.queryTokenCalls ?? 0) + 2;
  const sharesFile = (n: string) => locs.some((l) => sameFile(l, n));
  const scored: Array<{ issue: Issue; match: IssueMatch; raw: number }> = [];
  active = probe;
  try {
    for (const issue of issues) {
      if (q.selfId !== undefined && issue.id === q.selfId) continue;
      if (!isMatchCandidate(issue, opDate)) continue;
      // ISS-1511: one pass, each location normalised once; the first spelling of
      // each normalised location is the one reported (plan A v2, section 2).
      const firstSpelling = new Map<string, string>();
      for (const raw of issue.location ?? []) {
        const n = normalizeLocation(raw);
        if (n.length > 0 && !firstSpelling.has(n)) firstSpelling.set(n, raw);
      }
      const sharedLocations: string[] = [];
      for (const [n, raw] of firstSpelling) if (sharesFile(n)) sharedLocations.push(raw);
      const cLocs = [...firstSpelling.keys()];
      // The query locations the issue itself holds, computed once per candidate.
      const parentHits = sharedLocations.length === 0 ? locs.map(() => false) : locs.map((l) => cLocs.some((c) => sameFile(l, c)));
      const matchedQueryLocs = parentHits.filter(Boolean).length;
      const cComps = normalizeComponents(issue.components);
      const sharedComponents = cComps.filter((c) => comps.includes(c));
      const parentAnchored = sharedLocations.length > 0 || sharedComponents.length > 0;
      // ISS-1509: an anchor held only by an addendum is seen before the issue is rejected.
      const view = readAddenda(issue, probe);
      const eligible = addendaWindow(view.entries).filter((e) =>
        parentAnchored || normalizeLocations(e.location).some(sharesFile));
      if (!parentAnchored && eligible.length === 0) continue;
      if (probe) probe.tokenised++;
      const union = new Set([...comps, ...cComps]).size;
      const compFrac = union === 0 ? 0 : sharedComponents.length / union;
      let titleOverlap = 0;
      let bodyOverlap = 0;
      let best: { raw: number; addendumId?: string; addendumOverlap?: number } | undefined;
      if (parentAnchored) {
        const cTitle = tokens(issue.title);
        const cBody = new Set([...cTitle, ...tokens((issue.impact ?? "").slice(0, IMPACT_CHARS))]);
        titleOverlap = jaccard(qTitle, cTitle);
        bodyOverlap = jaccard(qBody, cBody);
        if (titleOverlap >= TITLE_GATE || bodyOverlap >= BODY_GATE) {
          const locFrac = locs.length === 0 ? 0 : matchedQueryLocs / locs.length;
          best = { raw: 3 * locFrac + 2 * compFrac + 4 * titleOverlap + 4 * bodyOverlap };
        }
      }
      for (const e of eligible) {
        const overlap = jaccard(qBody, tokens(e.text.slice(0, ADDENDUM_TEXT_CHARS)));
        if (overlap < BODY_GATE) continue;
        const entryLocs = normalizeLocations(e.location);
        const hit = locs.filter((l, i) => parentHits[i] || entryLocs.some((c) => sameFile(l, c))).length;
        const raw = 3 * (locs.length === 0 ? 0 : hit / locs.length) + 2 * compFrac + 4 * overlap;
        // A tie keeps the issue's own score, then the earlier entry in the window.
        if (!best || raw > best.raw) best = { raw, addendumId: e.id, addendumOverlap: overlap };
      }
      if (!best) continue;
      scored.push({
        issue,
        raw: best.raw,
        match: {
          id: issue.id,
          displayId: issue.displayId ?? issue.id,
          status: issue.status,
          title: issue.title,
          score: Math.round(best.raw * 100) / 100,
          sharedLocations,
          sharedComponents,
          titleOverlap: Math.round(titleOverlap * 100) / 100,
          bodyOverlap: Math.round(bodyOverlap * 100) / 100,
          matchedBy: best.addendumId === undefined ? "issue" : "addendum",
          ...(best.addendumId === undefined ? {} : {
            addendumId: best.addendumId,
            addendumOverlap: Math.round((best.addendumOverlap ?? 0) * 100) / 100,
          }),
        },
      });
    }
  } finally {
    active = undefined;
  }
  scored.sort((a, b) =>
    b.raw - a.raw ||
    displayNumber(a.issue) - displayNumber(b.issue) ||
    (a.issue.id < b.issue.id ? -1 : a.issue.id > b.issue.id ? 1 : 0));
  return scored.slice(0, MATCH_LIMIT).map((s) => s.match);
}

/** ISS-1509 B2: the most candidates the locked pre-check fully scores (pen ruling: 10). */
export const PRECHECK_CAP = 10;
/** ISS-1509 B2: the stripped-title overlap a refusal needs (rule c, fitted on the same data). */
export const PRECHECK_TITLE_OVERLAP = 0.45;
/** ISS-1509 B2: the score a refusal needs (rule b). */
export const PRECHECK_SCORE = 3.0;

/** Counters for the pre-check rows: titles tested against rule (c), and full scorings. */
export interface PrecheckProbe {
  titleTests: number;
  fullScorings: number;
}

/** A title with its leading bracket tags ("[review] [P1] ...") removed. */
export function strippedTitle(title: string): string {
  return title.replace(/^(\s*\[[^\]]*\])+\s*/, "");
}

/**
 * ISS-1509 B2: the bounded best-effort search run inside the create lock when
 * the project refuses possible duplicates. Among open or inprogress candidates
 * anchored by their own locations or components whose stripped titles overlap
 * the query's by at least PRECHECK_TITLE_OVERLAP, ordered by that overlap
 * (descending), display number, then canonical id, it fully scores at most
 * PRECHECK_CAP and returns those that qualify: the matcher's gates, a score of
 * at least PRECHECK_SCORE. A match only through an addendum fails rule (c)
 * first: the candidate's own title must agree.
 * At most MATCH_LIMIT, best first. A qualifying candidate beyond the cap is
 * not searched; the advisory after the lock still reports it.
 */
export function precheckPossibleDuplicates(
  issues: readonly Issue[],
  q: IssueMatchQuery,
  opDate: string,
  probe?: PrecheckProbe,
): IssueMatch[] {
  if (!matchQueryUsable(q)) return [];
  const locs = normalizeLocations(q.locations);
  const comps = normalizeComponents(q.components);
  const qTitle = tokens(strippedTitle(q.title ?? ""));
  const passing: Array<{ issue: Issue; overlap: number }> = [];
  for (const issue of issues) {
    if (q.selfId !== undefined && issue.id === q.selfId) continue;
    if ((issue as { deletedAt?: unknown }).deletedAt !== undefined) continue;
    if (issue.status !== "open" && issue.status !== "inprogress") continue;
    const anchored = normalizeComponents(issue.components).some((c) => comps.includes(c))
      || (issue.location ?? []).some((raw) => { const n = normalizeLocation(raw); return n.length > 0 && locs.some((l) => sameFile(l, n)); });
    if (!anchored) continue;
    if (probe) probe.titleTests++;
    const overlap = jaccard(qTitle, tokens(strippedTitle(issue.title)));
    if (overlap >= PRECHECK_TITLE_OVERLAP) passing.push({ issue, overlap });
  }
  passing.sort((a, b) => b.overlap - a.overlap
    || displayNumber(a.issue) - displayNumber(b.issue)
    || (a.issue.id < b.issue.id ? -1 : a.issue.id > b.issue.id ? 1 : 0));
  const out: IssueMatch[] = [];
  let scored = 0;
  for (const { issue } of passing) {
    if (scored >= PRECHECK_CAP || out.length >= MATCH_LIMIT) break;
    scored++;
    if (probe) probe.fullScorings++;
    const m = matchIssues([issue], q, opDate)[0];
    if (m && m.score >= PRECHECK_SCORE) out.push(m);
  }
  return out.sort((a, b) => b.score - a.score);
}
