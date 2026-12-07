/**
 * T-572 first slice, commit A: the read-only journey commands. `journey get`
 * and `journey list` show each journey with its derived state and every
 * diagnostic (unresolved, left out, unreadable) beside it, so an incomplete
 * projection never reads as a finished one.
 */
import { ExitCode } from "../../core/output-formatter.js";
import type { CommandResult } from "../types.js";
import type { Journey } from "../../models/journey.js";

/** Journeys shown per list; items shown per array; warnings and ambiguous matches shown; output bytes. */
export const JOURNEY_READ_LIMITS = { journeys: 100, items: 50, warnings: 20, matches: 20, bytes: 64 * 1024 };

/** The first `n` of `xs`, with the exact total and how many were left out. */
const capped = <T>(xs: readonly T[], n: number) => ({ shown: xs.slice(0, n), total: xs.length, omitted: Math.max(0, xs.length - n) });

export async function handleJourneyRead(root: string, args: { ref?: string; all?: boolean; scope?: string }, format: "md" | "json", limits = JOURNEY_READ_LIMITS, landingDeps?: import("../../core/owner-landing.js").LandingDeps): Promise<CommandResult> {
  const { loadProjectNoRecover } = await import("../../core/project-loader.js");
  const { loadJourneys, lookupJourney, projectJourney, deriveJourneyState, isActiveJourney } = await import("../../core/journeys.js");
  const { mdFieldMax } = await import("./watch.js");
  const one = (v: string, max = 200) => mdFieldMax(v, max);
  const { state } = await loadProjectNoRecover(root);
  const load = loadJourneys(root);
  const scanNote = load.incomplete === null ? null : `the journey scan stopped early (${load.incomplete} limit); results are incomplete`;
  let candidates: readonly Journey[];
  if (args.ref !== undefined) {
    const found = lookupJourney(load.journeys, args.ref, load.incomplete === null);
    if (found.kind === "unknown") return { output: `Refused: ${scanNote}, so "${one(args.ref)}" cannot be resolved with certainty; use a hash of a loaded journey.`, exitCode: ExitCode.USER_ERROR };
    if (found.kind === "not-found") return { output: `No journey matches "${one(args.ref)}" (by hash, or by the title of one active journey).`, exitCode: ExitCode.USER_ERROR };
    if (found.kind === "ambiguous") {
      const m = capped(found.matches, limits.matches);
      return {
        output: [`Refused: the title matches ${m.total} active journeys; use a hash:`, ...m.shown.map((j) => `- ${j.id}: ${one(j.title)}`), ...(m.omitted > 0 ? [`- ${m.omitted} more not shown`] : [])].join("\n"),
        exitCode: ExitCode.USER_ERROR,
      };
    }
    candidates = [found.journey];
  } else {
    candidates = load.journeys.filter((j) => (args.all || isActiveJourney(j)) && (args.scope === undefined || j.scope === args.scope));
  }
  // Choose what is shown first, then project only that.
  const picked = capped(candidates, limits.journeys);
  // T-572 D: landing from the owner view's reader, ONE budgeted read per render (none when nothing is shown).
  const { readLanding, pathLanding, pathLandingLine, LANDING_TEXT } = await import("../../core/owner-landing.js");
  const landing = picked.shown.length > 0 ? await readLanding(root, state, landingDeps) : null;
  const rows = picked.shown.map((j) => {
    const p = projectJourney(state, j);
    const pl = pathLanding(landing!, p.leaves.map((t) => t.id));
    return { journey: j, projection: p, state: deriveJourneyState(j, p), landing: pl, landingLine: one(pathLandingLine(pl, landing!), 400) };
  });
  const warns = capped(load.warnings, limits.warnings);
  const partial = load.warnings.length > 0 || load.incomplete !== null;
  const detail = args.ref !== undefined;

  if (format === "json") {
    const body = (n: number) => ({
      partial,
      scanIncomplete: load.incomplete,
      landing: landing === null ? null : landing.state === "ok"
        ? { basis: one(landing.basis), unknown: null, qualification: LANDING_TEXT.qualification }
        : { basis: null, unknown: landing.reason, qualification: LANDING_TEXT.qualification },
      journeyWarnings: { shown: warns.shown.map((w) => ({ ...w, file: one(w.file), message: one(w.message, 400) })), total: warns.total, omitted: warns.omitted },
      journeys: rows.slice(0, n).map((r) => {
        const arr = <T>(xs: readonly T[]) => capped(xs, limits.items);
        return {
          id: r.journey.id, title: r.journey.title, scope: r.journey.scope, lifecycle: r.journey.lifecycle ?? "active",
          state: r.state.state, detail: r.state.detail, counts: r.state.counts, complete: r.projection.complete,
          landing: r.landing,
          leaves: arr(r.projection.leaves.map((t) => t.id)),
          excluded: arr(r.projection.excluded),
          unresolved: arr(r.projection.unresolved),
          uncertainFiles: arr(r.projection.uncertainFiles.map((f) => one(f))),
          ...(detail ? { children: arr(r.journey.children), notes: r.journey.notes ?? null } : {}),
        };
      }),
      total: picked.total,
      omitted: picked.total - n,
    });
    let n = rows.length;
    let text = JSON.stringify(body(n), null, 2);
    while (n > 0 && Buffer.byteLength(text, "utf-8") > limits.bytes) text = JSON.stringify(body(--n), null, 2);
    return { output: text, exitCode: ExitCode.OK };
  }

  const head: string[] = [];
  if (scanNote) head.push(`Partial: ${scanNote}`);
  if (warns.total > 0) {
    head.push(`Partial: ${warns.total} journey file(s) unreadable`);
    for (const w of warns.shown) head.push(`- ${one(w.file)}: ${w.reason}`);
    if (warns.omitted > 0) head.push(`- ${warns.omitted} more not shown`);
  }
  if (head.length > 0) head.push("");
  if (rows.length === 0 && !detail) head.push("No journeys.");
  if (rows.length > 0) head.push(LANDING_TEXT.qualification, "");
  const blocks = rows.map((r) => {
    const j = r.journey;
    const lines = [`- ${j.id} [${j.scope}${j.lifecycle && j.lifecycle !== "active" ? `, ${j.lifecycle}` : ""}] ${one(j.title)}`, `  - ${r.state.state}: ${r.state.detail}`, `  - ${r.landingLine}`];
    if (detail) {
      const list = <T>(label: string, xs: readonly T[], show: (x: T) => string) => {
        const c = capped(xs, limits.items);
        for (const x of c.shown) lines.push(`  - ${label}: ${show(x)}`);
        if (c.omitted > 0) lines.push(`  - ${c.omitted} more ${label.toLowerCase()} not shown (of ${c.total})`);
      };
      const leaves = capped(r.projection.leaves, limits.items);
      lines.push(`  - Tickets (${leaves.total}): ${leaves.shown.map((t) => t.id).join(", ") || "none"}${leaves.omitted > 0 ? `, ${leaves.omitted} more not shown` : ""}`);
      list("Unresolved", r.projection.unresolved, (u) => `${one(u.ref)} (${u.reason})`);
      list("Left out", r.projection.excluded, (e) => `${one(e.ref)} (${e.reason})`);
      list("Unreadable, could belong here", r.projection.uncertainFiles, (f) => one(f));
      if (j.notes) lines.push(`  - Notes: ${one(j.notes, 2000)}`);
    }
    return lines.join("\n");
  });
  const out = [...head];
  let used = Buffer.byteLength(out.join("\n"), "utf-8");
  let shown = 0;
  for (const b of blocks) {
    const cost = Buffer.byteLength(b + "\n", "utf-8");
    if (used + cost > limits.bytes - 256) break;
    out.push(b);
    used += cost;
    shown++;
  }
  const notShown = picked.total - shown;
  if (notShown > 0) out.push(`- ${notShown} more journeys not shown (of ${picked.total}; output limit)`);
  return { output: out.join("\n").trimEnd(), exitCode: ExitCode.OK };
}

/** T-572 B: one written journey, as the write commands print it. Every stored string through the one-line formatter. */
async function formatWritten(verb: string, j: Journey, format: "md" | "json"): Promise<string> {
  if (format === "json") {
    const { successEnvelope } = await import("../../core/output-formatter.js");
    return JSON.stringify(successEnvelope(j), null, 2);
  }
  const { mdFieldMax } = await import("./watch.js");
  const one = (v: string) => mdFieldMax(v, 200);
  return [`${verb} journey ${j.id}: ${one(j.title)}`, `- Scope: ${j.scope}`, `- Children (${j.children.length}): ${j.children.slice(0, 50).map(one).join(", ") || "none"}${j.children.length > 50 ? `, ${j.children.length - 50} more not shown` : ""}`].join("\n");
}

export async function handleJourneyCreate(
  root: string,
  args: { title: string; scope: string; child?: string[]; notes?: string },
  format: "md" | "json",
  deps: import("../../core/journey-write.js").JourneyWriteDeps = {},
): Promise<CommandResult> {
  const { createJourney } = await import("../../core/journey-write.js");
  const { proseFields, scanProseHygiene } = await import("../../core/command-hygiene.js");
  const j = await createJourney(root, { title: args.title, scope: args.scope, children: args.child ?? [], ...(args.notes !== undefined ? { notes: args.notes } : {}) }, deps);
  return { output: await formatWritten("Created", j, format), hygiene: scanProseHygiene(proseFields(args, ["title", "notes"])) };
}

export async function handleJourneyUpdate(
  root: string,
  ref: string,
  args: { title?: string; scope?: string; addChild?: string[]; removeChild?: string[]; notes?: string; lifecycle?: string },
  format: "md" | "json",
  deps: import("../../core/journey-write.js").JourneyWriteDeps = {},
): Promise<CommandResult> {
  const { updateJourney } = await import("../../core/journey-write.js");
  const { proseFields, scanProseHygiene } = await import("../../core/command-hygiene.js");
  const j = await updateJourney(root, ref, {
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(args.scope !== undefined ? { scope: args.scope } : {}),
    ...(args.notes !== undefined ? { notes: args.notes } : {}),
    ...(args.lifecycle !== undefined ? { lifecycle: args.lifecycle } : {}),
    addChildren: args.addChild ?? [],
    removeChildren: args.removeChild ?? [],
  }, deps);
  return { output: await formatWritten("Updated", j, format), hygiene: scanProseHygiene(proseFields(args, ["title", "notes"])) };
}

/** T-572 D: coverage limits: tickets listed by default and at most; output bytes. */
export const JOURNEY_COVERAGE_LIMITS = { defaultLimit: 50, maxLimit: 500, journeys: 50, bytes: 64 * 1024 };

/**
 * `journey coverage [--phase <id>] [--limit N]`: counted tickets in no active
 * release journey. Exact totals come first, from the full computation; lists
 * are cut at whole items with a count of what was left out. A partial result
 * says so on its header and beside every total, and never reads as complete.
 */
export async function handleJourneyCoverage(root: string, args: { phase?: string; limit?: number }, format: "md" | "json", limits = JOURNEY_COVERAGE_LIMITS): Promise<CommandResult> {
  const { loadProjectNoRecover } = await import("../../core/project-loader.js");
  const { loadJourneys } = await import("../../core/journeys.js");
  const { computeCoverage, isPartial } = await import("../../core/journey-coverage.js");
  const { mdFieldMax } = await import("./watch.js");
  const one = (v: string, max = 200) => mdFieldMax(v, max);
  const limit = args.limit ?? limits.defaultLimit;
  if (!Number.isInteger(limit) || limit < 1 || limit > limits.maxLimit) {
    return { output: `Refused: --limit must be a whole number from 1 to ${limits.maxLimit}.`, exitCode: ExitCode.USER_ERROR };
  }
  const { state, warnings } = await loadProjectNoRecover(root);
  if (args.phase !== undefined && !state.roadmap.phases.some((p) => p.id === args.phase)) {
    return { output: `Refused: no phase "${one(args.phase)}" in the roadmap.`, exitCode: ExitCode.USER_ERROR };
  }
  const c = computeCoverage(state, loadJourneys(root), warnings, args.phase);
  const partial = isPartial(c);
  const p = c.partial;
  const reasons = [
    ...(p.scanIncomplete !== null ? [`the journey scan stopped early (${p.scanIncomplete} limit)`] : []),
    ...(p.unreadableJourneys > 0 ? [`${p.unreadableJourneys} journey file(s) unreadable`] : []),
    ...(p.conflictedJourneys > 0 ? [`${p.conflictedJourneys} journey(s) with unresolved merge conflicts`] : []),
    ...(p.unreadableTickets > 0 ? [`${p.unreadableTickets} ticket file(s) unreadable`] : []),
    ...(p.incompleteJourneys > 0 ? [`${p.incompleteJourneys} counted journey(s) incomplete`] : []),
    ...(p.uncertainJourneys > 0 ? [`${p.uncertainJourneys} counted journey(s) uncertain (an unreadable ticket could belong)`] : []),
  ];
  const tickets = c.uncovered.slice(0, limit);
  const empties = c.emptyJourneys.slice(0, limits.journeys);
  const others = c.notCounted.slice(0, limits.journeys);
  /**
   * ONE budget over all three lists: whole records are dropped until the
   * serialised output fits, the trailing lists first (not counted, then empty
   * journeys, then tickets), so the main result survives longest. Totals stay
   * exact; each list reports what it omitted.
   */
  const fit = (render: (n: readonly [number, number, number]) => string): string => {
    const n: [number, number, number] = [tickets.length, empties.length, others.length];
    let text = render(n);
    while (Buffer.byteLength(text, "utf-8") > limits.bytes) {
      const i = n[2] > 0 ? 2 : n[1] > 0 ? 1 : n[0] > 0 ? 0 : -1;
      if (i < 0) break;
      n[i as 0 | 1 | 2]--;
      text = render(n);
    }
    return text;
  };

  if (format === "json") {
    const list = <T, R>(xs: readonly T[], shown: number, total: number, map: (x: T) => R) => ({ shown: xs.slice(0, shown).map(map), total, omitted: total - shown });
    const text = fit(([nt, ne, no]) => JSON.stringify({
      partial,
      partialReasons: reasons,
      phase: args.phase ?? null,
      eligible: c.eligible,
      uncoveredTotal: c.uncovered.length,
      uncoveredInAfter: c.uncoveredInAfter,
      uncoveredInNotIn: c.uncoveredInNotIn,
      byScope: c.byScope,
      uncovered: tickets.slice(0, nt).map((t) => ({ id: t.id, title: one(t.title) })),
      uncoveredOmitted: c.uncovered.length - nt,
      emptyJourneys: list(empties, ne, c.emptyJourneys.length, (j) => ({ id: j.id, title: one(j.title) })),
      notCounted: list(others, no, c.notCounted.length, (j) => ({ id: j.id, title: one(j.title), scope: j.scope, lifecycle: j.lifecycle ?? "active" })),
      truncated: nt < tickets.length || ne < empties.length || no < others.length,
    }, null, 2));
    return { output: text, exitCode: ExitCode.OK };
  }

  const qual = partial ? " found in what was read (partial, not a full count)" : "";
  const head = [
    `## Journey coverage${args.phase !== undefined ? ` (phase ${one(args.phase)})` : ""}${partial ? " | partial" : ""}`,
    "",
    ...(partial ? [`Partial: ${reasons.join("; ")}.`, ""] : []),
    `- Tickets counted: ${c.eligible}`,
    `- Tickets in no release journey: ${c.uncovered.length}${qual}`,
    ...(c.uncovered.length > 0 ? [`  - of those, in an "after" journey: ${c.uncoveredInAfter}; in a "not-in" journey: ${c.uncoveredInNotIn}`] : []),
    ...(c.uncovered.length === 0 && !partial && c.eligible > 0 ? ["- Every counted ticket is in a release journey."] : []),
    `- By scope (active journeys, tickets reached): ${c.byScope.map((b) => `${b.scope} ${b.journeys}, ${b.tickets}`).join("; ")}`,
    `- Release journeys with no current tickets: ${c.emptyJourneys.length}`,
    `- Not counted (after, not-in, archived or deleted): ${c.notCounted.length}`,
  ];
  const tag = (j: Journey) => `${j.scope}${j.lifecycle && j.lifecycle !== "active" ? `, ${j.lifecycle}` : ""}`;
  const text = fit(([nt, ne, no]) => {
    const out = [...head];
    const section = <T>(title: string, xs: readonly T[], shown: number, total: number, line: (x: T) => string, why: string) => {
      if (total === 0) return;
      out.push("", title);
      for (const x of xs.slice(0, shown)) out.push(line(x));
      if (total > shown) out.push(`- ... and ${total - shown} more not shown (${why})`);
    };
    section(`### Tickets in no release journey${partial ? " (partial)" : ""}`, tickets, nt, c.uncovered.length, (t) => `- ${t.id}: ${one(t.title)}`, nt < tickets.length ? "output limit" : "--limit");
    section("### Release journeys with no current tickets", empties, ne, c.emptyJourneys.length, (j) => `- ${j.id}: ${one(j.title)}`, ne < empties.length ? "output limit" : "list limit");
    section("### Not counted", others, no, c.notCounted.length, (j) => `- ${j.id} [${tag(j)}]: ${one(j.title)}`, no < others.length ? "output limit" : "list limit");
    return out.join("\n").trimEnd();
  });
  return { output: text, exitCode: ExitCode.OK };
}
