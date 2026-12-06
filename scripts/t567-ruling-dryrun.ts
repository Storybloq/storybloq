#!/usr/bin/env tsx
/**
 * T-567 commit 7 (plan section 9): a read-only dry run of the new ruling gates
 * against an existing board, for the pen to judge how the gates would land.
 *
 *   npx tsx scripts/t567-ruling-dryrun.ts <project-root>
 *
 * Run it on a COPY of a board, never the board itself. It writes nothing, and
 * prints counts only, never a ruling's text, tags or ids, so the output can be
 * shared without carrying board content.
 *
 * "Present-day potential conflicts": every accepted, binding ruling is judged
 * as if it were recorded today with no relation named.
 * - overlap: it would be refused with ruling_overlap_unresolved. Candidates
 *   are the binding rulings (the evaluated one excluded) that share two or
 *   more scope tags with it, or that the items citing it already cite. A
 *   ruling that records a relation (supersedes, extends, unrelatedTo) is not
 *   counted, since the gate would accept it.
 * - context_required, question_shaped, option_text_required: the first
 *   answer-shape problem in the gate's precedence order.
 * Also: rulings with an ending (recorded or by expiresOn), 1.15 records with
 * no status, and production ruling_current's heads, exclusions and
 * diagnostics.
 */
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { loadProjectNoRecover, PENDING_JOURNAL_MESSAGE, transactionJournalPresent } from "../src/core/project-loader.js";
import { loadRulingsSafe, loadUpwardBoard } from "../src/core/ruling-loader.js";
import { buildCitationResolutionContext } from "../src/core/ruling.js";
import { endingOf, isBinding, isEffectivelyAccepted, todayUtc } from "../src/core/ruling-lifecycle.js";
import { overlapCandidates, rootViewOf, rulingTextProblem } from "../src/core/ruling-gates.js";
import { rulingCurrent } from "../src/core/ruling-current.js";

/** The dry run's counts for one board, read-only. Exported for its test. */
export async function rulingDryRun(root: string, opDate: string = todayUtc()) {
  // Read-only means no recovery either: a pending transaction is refused
  // before anything is read, so the report never mixes two snapshots and no
  // journal is replayed or removed (Codex N1).
  if (await transactionJournalPresent(join(root, ".story"))) throw new Error(`${root}: ${PENDING_JOURNAL_MESSAGE}`);
  const scan = loadRulingsSafe(root);
  // Built exactly as `ruling current` builds it (handleRulingCurrent).
  const base = buildCitationResolutionContext(scan.rulings, scan.unavailableIds, scan.scanCompleteness, scan.hasUnrecoverableEntries, opDate);
  const upward = loadUpwardBoard(root);
  const local = upward ? { ...base, upward } : base;
  const rootView = rootViewOf(upward);
  const { state } = await loadProjectNoRecover(root);
  const items = [...state.tickets, ...state.issues] as ReadonlyArray<{ readonly citesRulings?: readonly string[] }>;

  const counts = {
    rulings: scan.rulings.length,
    unreadable: scan.unavailableIds.size,
    scanComplete: scan.scanCompleteness === "complete" && !scan.hasUnrecoverableEntries,
    root: rootView.kind,
    binding: 0,
    overlap: 0,
    overlapRootOnly: 0,
    context_required: 0,
    question_shaped: 0,
    option_text_required: 0,
    endedRecorded: 0,
    endedByDate: 0,
    noStatus: 0,
  };

  for (const r of scan.rulings) {
    if ((r as { status?: unknown }).status === undefined) counts.noStatus++;
    const lc = local.lifecycleById.get(r.id);
    if (lc === undefined || !isEffectivelyAccepted(lc)) continue;
    const ending = endingOf(r, opDate);
    if (ending?.source === "recorded") counts.endedRecorded++;
    else if (ending?.source === "date") counts.endedByDate++;
    // Effective acceptance includes superseded predecessors; only a ruling
    // that binds now is counted or judged (Codex N2).
    if (!isBinding(lc, ending)) continue;
    counts.binding++;

    // Context and alternatives are stored under narrative, as every gated write records them.
    const problem = rulingTextProblem({ text: r.text, context: r.narrative?.context, alternatives: r.narrative?.alternatives });
    if (problem?.code === "ruling_context_required") counts.context_required++;
    else if (problem?.code === "ruling_text_question_shaped") counts.question_shaped++;
    else if (problem?.code === "ruling_option_text_required") counts.option_text_required++;

    const related = (r.supersedes ?? null) !== null || (r.extends?.length ?? 0) > 0 || r.unrelatedTo !== undefined;
    if (related) continue;
    const cited = new Set(items.filter((i) => i.citesRulings?.includes(r.id)).flatMap((i) => i.citesRulings ?? []));
    const candidates = overlapCandidates({ tags: r.scopeTags, cited, excludeId: r.id }, local, rootView, opDate);
    if (candidates.length > 0) {
      counts.overlap++;
      if (candidates.every((c) => c.origin === "root")) counts.overlapRootOnly++;
    }
  }

  const current = rulingCurrent(local, opDate);
  const heads = new Set(current.groups.flatMap((g) => g.heads.map((h) => `${h.origin}:${h.id}`)));
  const diagnostics: Record<string, number> = {};
  for (const d of current.diagnostics) diagnostics[`${d.kind}:${d.origin}`] = (diagnostics[`${d.kind}:${d.origin}`] ?? 0) + 1;
  return {
    opDate,
    presentDayPotentialConflicts: counts,
    rulingCurrent: {
      heads: heads.size,
      localHeads: [...heads].filter((h) => h.startsWith("local:")).length,
      groups: current.groups.length,
      excludedBinding: counts.binding - [...heads].filter((h) => h.startsWith("local:")).length,
      diagnostics,
    },
  };
}

async function main(): Promise<void> {
  const arg = process.argv[2];
  if (!arg) {
    console.error("usage: npx tsx scripts/t567-ruling-dryrun.ts <project-root>");
    process.exit(2);
  }
  console.log(JSON.stringify(await rulingDryRun(resolve(arg)), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
