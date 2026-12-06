/**
 * ISS-1431 (plan A): possible duplicates for an issue about to be filed or
 * searched for. Pure and offline: no file reads, no embeddings. The rule was
 * measured on a copy of this board (plan A v2, section 1): a candidate is a
 * possible duplicate only when it shares a location or a component AND its
 * words overlap, so two unrelated defects in one file are never matched on
 * the file alone.
 */
import type { Issue } from "../models/issue.js";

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
}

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
  const sa = a.split("/").filter(Boolean);
  const sb = b.split("/").filter(Boolean);
  if (sa.length === 0 || sb.length === 0) return false;
  const n = Math.min(sa.length, sb.length);
  if (sa.length !== sb.length && n < 2) return false;
  for (let i = 1; i <= n; i++) if (sa[sa.length - i] !== sb[sb.length - i]) return false;
  return true;
}

export function tokens(text: string): Set<string> {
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
 * MATCH_LIMIT. A candidate's text is tokenised at most once per call, and
 * only when it shares a location or component; `probe` counts it for tests.
 */
export function matchIssues(
  issues: readonly Issue[],
  q: IssueMatchQuery,
  opDate: string,
  probe?: { tokenised: number },
): IssueMatch[] {
  const locs = normalizeLocations(q.locations);
  const comps = normalizeComponents(q.components);
  if (locs.length === 0 && comps.length === 0) return [];
  const qTitle = tokens(q.title ?? "");
  const qBody = tokens(`${q.title ?? ""} ${q.finding ?? ""}`);
  const scored: Array<{ issue: Issue; match: IssueMatch; raw: number }> = [];
  for (const issue of issues) {
    if (q.selfId !== undefined && issue.id === q.selfId) continue;
    if (!isMatchCandidate(issue, opDate)) continue;
    const cLocs = normalizeLocations(issue.location);
    const spelled = (issue.location ?? []).filter((raw, i, all) => {
      const n = normalizeLocation(raw);
      return n.length > 0 && all.findIndex((r) => normalizeLocation(r) === n) === i;
    });
    const cComps = normalizeComponents(issue.components);
    // Reported in the candidate's own spelling (plan A v2, section 2).
    const sharedLocations = spelled.filter((raw) => locs.some((l) => sameFile(l, normalizeLocation(raw))));
    const matchedQueryLocs = locs.filter((l) => cLocs.some((c) => sameFile(l, c))).length;
    const sharedComponents = cComps.filter((c) => comps.includes(c));
    if (sharedLocations.length === 0 && sharedComponents.length === 0) continue;
    if (probe) probe.tokenised++;
    const cTitle = tokens(issue.title);
    const cBody = new Set([...cTitle, ...tokens((issue.impact ?? "").slice(0, IMPACT_CHARS))]);
    const titleOverlap = jaccard(qTitle, cTitle);
    const bodyOverlap = jaccard(qBody, cBody);
    if (titleOverlap < TITLE_GATE && bodyOverlap < BODY_GATE) continue;
    const locFrac = locs.length === 0 ? 0 : matchedQueryLocs / locs.length;
    const union = new Set([...comps, ...cComps]).size;
    const compFrac = union === 0 ? 0 : sharedComponents.length / union;
    const raw = 3 * locFrac + 2 * compFrac + 4 * titleOverlap + 4 * bodyOverlap;
    scored.push({
      issue,
      raw,
      match: {
        id: issue.id,
        displayId: issue.displayId ?? issue.id,
        status: issue.status,
        title: issue.title,
        score: Math.round(raw * 100) / 100,
        sharedLocations,
        sharedComponents,
        titleOverlap: Math.round(titleOverlap * 100) / 100,
        bodyOverlap: Math.round(bodyOverlap * 100) / 100,
      },
    });
  }
  scored.sort((a, b) =>
    b.raw - a.raw ||
    displayNumber(a.issue) - displayNumber(b.issue) ||
    (a.issue.id < b.issue.id ? -1 : a.issue.id > b.issue.id ? 1 : 0));
  return scored.slice(0, MATCH_LIMIT).map((s) => s.match);
}
