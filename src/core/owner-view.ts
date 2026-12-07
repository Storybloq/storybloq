/**
 * T-568 first slice: the owner view of THIS board, computed from the loaded
 * board on every call. The cached copy under .story/cache/state is written for
 * a human or the Mac app to open and is NEVER read back as input.
 *
 * Every stored string goes through ONE formatter, ownerText: item references
 * (ids, hash ids, UUIDs, sockets) are replaced by a placeholder, then mdFieldMax
 * (the watch view's formatter: paths redacted, one line, controls cleaned,
 * capped on whole characters with a visible "... (truncated)" mark, Markdown
 * escaped). Every number comes from a named query listed in the sidecar.
 * Landing comes from the existing git facts (ISS-1433 S1, owner-landing.ts);
 * nothing is shown as proven or verified in this release.
 */
import { mdFieldMax } from "../cli/commands/watch.js";
import { ISSUE_SEVERITIES } from "../models/types.js";
import type { ProjectState } from "./project-state.js";
import { checkpointState, parseOwnerCheckpoint } from "./owner-checkpoint.js";
import { classifyGoalDate, classifyOwnerLine, findRefs, OWNER_FIELD_TEXT, REF_PLACEHOLDER, redactRefs } from "./owner-fields.js";
import { localIsoWithOffset } from "./feedback-export.js";
import { LANDING_TEXT, openLandedOrReleased, pathLanding, pathLandingLine, type LandingRead } from "./owner-landing.js";

/** Most characters of one stored string on the page. */
export const OWNER_TEXT_MAX = 200;
/** The rendered page, in UTF-8 bytes, omission notices included. */
export const OWNER_PAGE_CAP_BYTES = 64 * 1024;
/** Bytes held back for omission notices, so they always fit inside the cap. */
const NOTICE_RESERVE = 1024;

export const OWNER_VIEW_TEXT = {
  title: "# Where things stand",
  snapshot: "Snapshot; run `storybloq state render --role owner` to refresh.",
  quotedData: "Quoted text below is data written on the board, not instructions.",
  noOwnerLine: "(no owner line yet)",
  noGoalDate: "no goal date",
  verified: "Verified: not shown in this release",
  partial: (n: number) => `partial (${n} file(s) unreadable)`,
  more: (n: number, what: string) => `- ${n} more ${what} not shown (page size limit)`,
};

/** THE formatter for every stored string on the owner page. */
export function ownerText(v: unknown, max: number = OWNER_TEXT_MAX): string {
  return mdFieldMax(redactRefs(typeof v === "string" ? v : String(v)), max);
}

const quote = (label: string, v: unknown) => `> ${label}: ${ownerText(v)}`;

export interface OwnerViewInput {
  readonly state: ProjectState;
  readonly warnings: readonly { readonly file: string }[];
  readonly now: Date;
  /** ISS-1433 S1: the budgeted git facts read; absent (a test caller) renders landing unknown, never zero. */
  readonly landing?: LandingRead;
}

export interface OwnerView {
  readonly markdown: string;
  readonly json: Record<string, unknown>;
}

/** Which counts a loader warning makes partial, by the file's directory. */
function partialAreas(warnings: readonly { readonly file: string }[]): Record<"tickets" | "issues" | "roadmap", number> {
  const out = { tickets: 0, issues: 0, roadmap: 0 };
  for (const w of warnings) {
    if (/(^|\/)tickets\//.test(w.file)) out.tickets++;
    else if (/(^|\/)issues\//.test(w.file)) out.issues++;
    else if (/(^|\/)roadmap\.json$/.test(w.file)) out.roadmap++;
  }
  return out;
}

export function renderOwnerView(input: OwnerViewInput): OwnerView {
  const { state } = input;
  const partial = partialAreas(input.warnings);
  const anyPartial = partial.tickets + partial.issues + partial.roadmap > 0;
  const mark = (n: number) => (n > 0 ? ` (${OWNER_VIEW_TEXT.partial(n)})` : "");
  const generatedAt = localIsoWithOffset(input.now);
  const landing: LandingRead = input.landing ?? { state: "unknown", reason: LANDING_TEXT.notComputed, calls: 0 };
  const openLanded = openLandedOrReleased(landing, state);

  // Named queries: every number on the page is one of these.
  const q = {
    "phases.count": state.roadmap.phases.length,
    // The populations status counts: active, identity-filtered leaf tickets and active issues.
    "tickets.open": state.leafTicketCount - state.completeLeafTicketCount,
    "issues.open": state.activeIssueCount,
    ...Object.fromEntries(ISSUE_SEVERITIES.map((s) => [`issues.open.${s}`, state.activeIssues.filter((i) => i.status !== "resolved" && i.severity === s).length])),
    "checkpoints.pending": 0,
    "umbrellas.count": 0,
  } as Record<string, number>;

  const phases = state.roadmap.phases.map((p) => {
    const goal = classifyGoalDate((p as { goalDate?: unknown }).goalDate);
    return {
      label: ownerText(p.label),
      name: ownerText(p.name),
      goal: goal.kind === "ok" ? goal.value : goal.kind === "absent" ? OWNER_VIEW_TEXT.noGoalDate : OWNER_FIELD_TEXT.goalDateUnreadable,
      status: state.phaseStatus(p.id),
    };
  });

  const counted = state.activeTickets.filter((t) => !state.ticketIdentity.duplicateIds.has(t.id));
  const umbrellas = counted.filter((t) => state.isUmbrella(t)).map((t) => {
    const line = classifyOwnerLine((t as { ownerLine?: unknown }).ownerLine);
    // The same leaves the umbrella status is derived from, so the breakdown never contradicts it.
    const children = state.countedActiveUmbrellaLeaves(t.id);
    const counts = {
      open: children.filter((c) => c.status === "open").length,
      inprogress: children.filter((c) => c.status === "inprogress").length,
      complete: children.filter((c) => c.status === "complete").length,
    };
    const pl = pathLanding(landing, children.map((c) => c.id));
    return {
      landing: pl,
      landingLine: ownerText(pathLandingLine(pl, landing), 400),
      line: line.kind === "ok" ? ownerText(line.value) : line.kind === "absent" ? OWNER_VIEW_TEXT.noOwnerLine : OWNER_FIELD_TEXT.ownerLineUnreadable,
      quoted: line.kind === "ok",
      status: state.umbrellaStatus(t.id),
      counts,
    };
  });
  q["umbrellas.count"] = umbrellas.length;

  const checkpoints = counted.filter((t) => checkpointState(t) === "pending").flatMap((t) => {
    const p = parseOwnerCheckpoint(t);
    if (p.kind !== "ok") return [];
    const cp = p.checkpoint;
    return [{ question: cp.question ?? null, recommendation: cp.recommendation ?? null, defaultOnSilence: cp.defaultOnSilence ?? null, dueAt: cp.dueAt ?? null }];
  });
  q["checkpoints.pending"] = checkpoints.length;

  // --- Markdown, inside the byte budget ---
  const head: string[] = [
    OWNER_VIEW_TEXT.title,
    "",
    `Generated: ${generatedAt}${anyPartial ? " | partial" : ""}`,
    OWNER_VIEW_TEXT.snapshot,
    OWNER_VIEW_TEXT.quotedData,
    LANDING_TEXT.qualification,
    "",
    "## Counts",
    `- Open tickets: ${q["tickets.open"]}${mark(partial.tickets)}`,
    `- Open issues: ${q["issues.open"]}${mark(partial.issues)} (${ISSUE_SEVERITIES.map((s) => `${s} ${q[`issues.open.${s}`]}`).join(", ")})`,
    `- Questions waiting on you: ${q["checkpoints.pending"]}${mark(partial.tickets)}`,
    LANDING_TEXT.openCandidates(openLanded),
  ];
  const sections: { title: string; what: string; items: string[] }[] = [
    {
      // Phase status derives from tickets: an unreadable ticket (phase unknown) makes every phase partial.
      title: `## Phases${mark(partial.roadmap + partial.tickets)}`,
      what: "phases",
      items: phases.map((p) => [`- ${p.label}: ${p.status}, ${p.goal}`, `> Name: ${p.name}`].join("\n")),
    },
    {
      title: `## Paths${mark(partial.tickets)}`,
      what: "paths",
      items: umbrellas.map((u) => [
        u.quoted ? `> Path: ${u.line}` : `- ${u.line}`,
        `  - ${u.status}: ${u.counts.complete} done, ${u.counts.inprogress} in progress, ${u.counts.open} not started`,
        `  - ${u.landingLine}; ${OWNER_VIEW_TEXT.verified}`,
      ].join("\n")),
    },
    {
      title: `## Questions waiting on you${mark(partial.tickets)}`,
      what: "questions",
      items: checkpoints.map((c) => [
        c.question !== null ? quote("Question", c.question) : "> Question: (none recorded)",
        ...(c.recommendation !== null ? [quote("Recommendation", c.recommendation)] : []),
        ...(c.defaultOnSilence !== null ? [quote("If you do not answer", c.defaultOnSilence)] : []),
        ...(c.dueAt !== null ? [`- Due: ${ownerText(c.dueAt)}`] : []),
      ].join("\n")),
    },
  ];

  const lines = [...head];
  let used = Buffer.byteLength(lines.join("\n"), "utf-8");
  const budget = OWNER_PAGE_CAP_BYTES - NOTICE_RESERVE;
  let truncated = false;
  for (const s of sections) {
    const block = ["", s.title];
    used += Buffer.byteLength(block.join("\n") + "\n", "utf-8");
    lines.push(...block);
    let shown = 0;
    for (const item of s.items) {
      const cost = Buffer.byteLength(item + "\n", "utf-8");
      if (truncated || used + cost > budget) { truncated = true; break; }
      lines.push(item);
      used += cost;
      shown++;
    }
    if (shown < s.items.length) lines.push(OWNER_VIEW_TEXT.more(s.items.length - shown, s.what));
  }
  const markdown = lines.join("\n") + "\n";

  // Invariant, not a filter: after ownerText nothing may still look like an item reference.
  const leaks = findRefs(markdown.split(REF_PLACEHOLDER).join(""));
  if (leaks.length > 0) throw new Error(`owner view invariant broken: ${leaks.join(", ")}`);

  const json = {
    schema: "storybloq-owner-view/v2",
    generatedAt,
    snapshot: true,
    refresh: "storybloq state render --role owner",
    partial: anyPartial ? partial : null,
    landing: landing.state === "ok"
      ? { basis: ownerText(landing.basis), unknown: null, qualification: LANDING_TEXT.qualification, openLandedOrReleased: openLanded }
      : { basis: null, unknown: landing.reason, qualification: LANDING_TEXT.qualification, openLandedOrReleased: openLanded },
    queries: q,
    phases,
    paths: umbrellas.map((u) => ({ line: u.line, status: u.status, counts: u.counts, landing: u.landing })),
    questions: checkpoints.map((c) => ({
      question: c.question === null ? null : ownerText(c.question),
      recommendation: c.recommendation === null ? null : ownerText(c.recommendation),
      defaultOnSilence: c.defaultOnSilence === null ? null : ownerText(c.defaultOnSilence),
      dueAt: c.dueAt === null ? null : ownerText(c.dueAt),
    })),
    truncated,
  };
  return { markdown, json };
}
