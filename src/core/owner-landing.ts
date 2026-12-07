/**
 * ISS-1433 S1: landing on the owner view, read from the git facts that already
 * exist (core/git-facts). Nothing is derived anew and nothing is written.
 *
 * What the counts mean, and what they do not: an item counts when a commit
 * whose SUBJECT names it is reachable from the default target (landed) or from
 * a release tag (released). That may miss work (a generic squash subject) or
 * misattribute it (an unrelated commit naming the id), and it uses the refs on
 * this machine without fetching. Released does not imply landed: a tag on an
 * unmerged branch is released without being on the default branch, so the two
 * are counted apart and only combined as "landed or released". Nothing here is
 * "proven"; proof is a separate contract.
 *
 * The read has a total wall-clock budget (LANDING_BUDGET_MS), checked before
 * every git command through the runner's gitBudget; past it no further command
 * is spawned and landing is unknown ("time budget") while the page renders.
 * HONEST LIMIT: the synchronous graph parse after the walk cannot be cancelled;
 * it is bounded by the existing commit cap (DEFAULT_MAX_GRAPH_COMMITS), not by
 * this budget. Any failure of this optional enrichment, thrown or returned,
 * gives unknown with a fixed, safe reason; the page never fails because of it.
 */
import { gitBudget } from "./git-facts/runner.js";
import { gitCounts, readGitFacts, type GitFactsView } from "./git-facts/facts.js";
import type { ProjectState } from "./project-state.js";

export const LANDING_BUDGET_MS = 3_000;

export type LandingRead =
  | { readonly state: "ok"; readonly view: GitFactsView; readonly basis: string; readonly calls: number }
  | { readonly state: "unknown"; readonly reason: string; readonly calls: number };

export interface LandingDeps {
  readonly read?: (root: string, state: ProjectState) => Promise<GitFactsView>;
  readonly budgetMs?: number;
}

/** D6: the basis names the ref actually used, never asserting that origin is absent. */
export function landingBasis(defaultRef: string): string {
  if (defaultRef.startsWith("refs/remotes/origin/")) return `origin/${defaultRef.slice("refs/remotes/origin/".length)}`;
  if (defaultRef.startsWith("refs/heads/")) return `the local ${defaultRef.slice("refs/heads/".length)} branch`;
  return "an unrecognised default ref";
}

/** D3/D4: one budgeted read; every failure becomes unknown with a fixed reason. */
export async function readLanding(root: string, state: ProjectState, deps: LandingDeps = {}): Promise<LandingRead> {
  const budget = { deadlineAt: Date.now() + (deps.budgetMs ?? LANDING_BUDGET_MS), calls: 0, exceeded: false };
  let view: GitFactsView;
  try {
    view = await gitBudget.run(budget, () => (deps.read ?? readGitFacts)(root, state));
  } catch (e) {
    const configured = e instanceof Error && /^gitState\.\w+: /.test(e.message);
    return { state: "unknown", reason: configured ? "configured pattern rejected" : "git facts failed", calls: budget.calls };
  }
  if (budget.exceeded) return { state: "unknown", reason: "time budget", calls: budget.calls };
  if (view.snapshot.status !== "ok") return { state: "unknown", reason: view.snapshot.reason, calls: budget.calls };
  return { state: "ok", view, basis: landingBasis(view.snapshot.defaultRef), calls: budget.calls };
}

export type PathLanding =
  | { readonly state: "ok"; readonly total: number; readonly landed: number; readonly released: number; readonly built: number; readonly none: number }
  | { readonly state: "empty" }
  | { readonly state: "unknown"; readonly reason: string };

/** D5: availability first; one unknown child makes the path unknown; no I/O. */
export function pathLanding(read: LandingRead, childIds: readonly string[]): PathLanding {
  if (read.state !== "ok") return { state: "unknown", reason: read.reason };
  if (childIds.length === 0) return { state: "empty" };
  let landed = 0;
  let released = 0;
  let built = 0;
  let none = 0;
  for (const id of childIds) {
    const s = read.view.stateOf(id);
    if (s.state === "unknown") return { state: "unknown", reason: s.reason };
    if (s.state === "landed") landed++;
    else if (s.state === "released") released++;
    else if (s.state === "built") built++;
    else none++;
  }
  return { state: "ok", total: childIds.length, landed, released, built, none };
}

export function pathLandingLine(p: PathLanding, read: LandingRead): string {
  if (p.state === "unknown") return `Landing: unknown (${p.reason})`;
  if (p.state === "empty") return "Landing: no parts";
  const basis = read.state === "ok" ? read.basis : "";
  return `Landing: ${p.landed + p.released} of ${p.total} parts landed or released (${p.landed} landed on ${basis}, ${p.released} released by tag); ${p.built} built on a branch, ${p.none} with no matching commit`;
}

/** D5: the owner-wide count is a number only when the facts are known. */
export function openLandedOrReleased(read: LandingRead, state: ProjectState): number | { readonly unknown: string } {
  if (read.state !== "ok") return { unknown: read.reason };
  const c = gitCounts(read.view, state);
  if (c.reason !== undefined) return { unknown: c.reason };
  return c.landedOpen;
}

export const LANDING_TEXT = {
  qualification:
    "Landing counts come from commits whose subject names an item: they may miss or misattribute work, and they use the refs on this machine without fetching. Landed is not verified.",
  openCandidates: (v: number | { unknown: string }) =>
    `- Open items with a landed or released commit (candidates to review before closing): ${typeof v === "number" ? v : `unknown (${v.unknown})`}`,
  notComputed: "not computed",
};
