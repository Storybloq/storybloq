/**
 * T-568 first slice: `storybloq state render --role owner`. Prints the owner
 * view of THIS board, computed now, and replaces the cached snapshot under
 * .story/cache/state (never committed, never read back).
 */
import type { LandingDeps } from "../../core/owner-landing.js";
import { join } from "node:path";
import { ExitCode } from "../../core/output-formatter.js";
import type { CommandResult } from "../types.js";
import type { WriteFs } from "../../core/feedback-export.js";

export const STATE_TEXT = {
  roleRefused: (role: string) => `role "${role}" is not in this release; only --role owner renders`,
  pendingJournal: "a transaction journal (.story/.txn.json) is pending and state render never recovers it; any ordinary write command (for example storybloq note update) recovers it, then render again.",
  snapshotStale: (warning: string) => `Warning: ${warning}; the cached .story/cache/state/owner.md may be OLDER than the page above.`,
};

export async function handleStateRender(root: string, role: string, format: "md" | "json", now: Date = new Date(), fs?: Partial<WriteFs>, landingDeps?: LandingDeps): Promise<CommandResult> {
  if (role !== "owner") return { output: `Refused: ${STATE_TEXT.roleRefused(role)}.`, exitCode: ExitCode.USER_ERROR };
  const { loadProjectNoRecover, transactionJournalPresent } = await import("../../core/project-loader.js");
  if (await transactionJournalPresent(join(root, ".story"))) return { output: `Refused: ${STATE_TEXT.pendingJournal}`, exitCode: ExitCode.USER_ERROR };
  const { renderOwnerView } = await import("../../core/owner-view.js");
  const { replaceCacheFile } = await import("../../core/feedback-export.js");
  const loaded = await loadProjectNoRecover(root);
  // ISS-1433 S1: one budgeted git facts read; it never throws and never fails the page.
  const { readLanding } = await import("../../core/owner-landing.js");
  const landing = await readLanding(root, loaded.state, landingDeps);
  const view = renderOwnerView({ state: loaded.state, warnings: loaded.warnings, now, landing });
  const sidecar = JSON.stringify(view.json, null, 2) + "\n";
  let warning = await replaceCacheFile(root, "state", "owner.md", view.markdown, "cached snapshot", "the previous snapshot stays", fs);
  if (warning === null) warning = await replaceCacheFile(root, "state", "owner.json", sidecar, "cached snapshot sidecar", "the previous sidecar stays", fs);
  // JSON mode stays one parseable document: cache warnings are a field, never a trailing paragraph.
  if (format === "json") return { output: JSON.stringify({ ...view.json, cacheWarnings: warning === null ? [] : [STATE_TEXT.snapshotStale(warning)] }, null, 2), exitCode: ExitCode.OK };
  const body = view.markdown.trimEnd();
  return { output: warning === null ? body : `${body}\n\n${STATE_TEXT.snapshotStale(warning)}`, exitCode: ExitCode.OK };
}
