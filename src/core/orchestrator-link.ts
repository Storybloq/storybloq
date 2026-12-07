import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { resolveNodePath } from "../federation/resolver.js";
import { loadProject, withProjectLock, writeConfigUnlocked } from "./project-loader.js";
import type { Config } from "../models/config.js";

/**
 * T-520: writing the UPWARD pointer -- a node's record of which orchestrator
 * it belongs to.
 *
 * `config.orchestrator` has existed in the schema since federation shipped and
 * was written by nothing and read by nothing. Making it live is what makes
 * upward citation resolution reachable at all: without it a node cannot know
 * there is another board, because root discovery is registry-based (the
 * orchestrator lists its nodes) and never walks the filesystem upward.
 *
 * WHO may call this is the design decision, not how it writes. A node is a
 * SEPARATE GIT CHECKOUT, so the orchestrator writing into it would put an
 * uncommitted change in someone else's working tree that they did not make and
 * cannot explain. So:
 *
 *   - `storybloq node link`, run FROM the node by whoever owns that checkout,
 *     is the ordinary path and the backfill for every federation that predates
 *     this feature.
 *   - `storybloq_node_init` may also call it, because creating the node's
 *     `.story/` from the orchestrator is that tool's entire documented job --
 *     the tree is already being written by design, and a field in a config it
 *     is itself creating surprises nobody.
 *   - `node add` does NEITHER. It prints the command instead.
 */
export type OrchestratorLinkResult =
  | { readonly ok: true; readonly orchestratorRoot: string; readonly unchanged: boolean }
  | {
      readonly ok: false;
      readonly reason: string;
      /**
       * T-577: why. `other-root`: the node already points at a different board
       * (`current` names it) and the caller asked to refuse that. `drift`: the
       * config file changed between the locked read and the write, so nothing
       * was written. `check`: the caller's in-lock check refused. Absent: the
       * target could not be used.
       */
      readonly code?: "other-root" | "drift" | "check";
      readonly current?: string;
    };

export interface OrchestratorLinkOptions {
  /** T-577: refuse when the node already points at a DIFFERENT board (plain `node link` without --force; `node register`). */
  readonly refuseOther?: boolean;
  /** T-577: re-run inside the node's lock; a returned string refuses with that reason. */
  readonly checkInLock?: () => string | undefined;
  /** Test seam: runs inside the lock after the snapshot is read (the drift rows). */
  readonly afterSnapshot?: () => Promise<void> | void;
}

/** T-577: the canonical form of a recorded pointer, as the reader resolves it; undefined when it cannot be resolved. */
export function canonicalPointer(nodeRoot: string, pointer: string): string | undefined {
  const resolved = resolveNodePath(pointer, nodeRoot);
  if (resolved.absolutePath === undefined) return undefined;
  try {
    return realpathSync(resolved.absolutePath);
  } catch {
    return undefined;
  }
}

function readConfigBytes(nodeRoot: string): string | undefined {
  try {
    return readFileSync(join(nodeRoot, ".story", "config.json"), "utf-8");
  } catch {
    return undefined;
  }
}

export async function writeOrchestratorPointer(
  nodeRoot: string,
  orchestratorPath: string,
  opts: OrchestratorLinkOptions = {},
): Promise<OrchestratorLinkResult> {
  // The same resolution the reader will perform, run here so a pointer that
  // could never be followed is refused at the moment it is written rather than
  // surfacing later as a warning on every validate.
  const resolved = resolveNodePath(orchestratorPath, nodeRoot);
  if (!resolved.resolved) {
    return { ok: false, reason: `cannot use ${orchestratorPath} as an orchestrator: ${resolved.reason}` };
  }
  // No second self-reference check here: `resolveNodePath` already refuses it,
  // by comparing REALPATHS, which is strictly stronger than anything this
  // function could add with `resolve()` alone. A weaker duplicate of a
  // stronger check is a liability, not a belt.
  const orchestratorRoot = resolved.absolutePath;

  let outcome: OrchestratorLinkResult = { ok: false, reason: "write did not complete" };
  // The node's OWN lock, on the node's OWN config. Note the contrast with the
  // read path, which never locks the other board: this writes the project it
  // is being run in, which is ordinary, and reads a board it does not own,
  // which must never take a lock there.
  await withProjectLock(nodeRoot, { strict: false }, async () => {
    const refused = opts.checkInLock?.();
    if (refused !== undefined) {
      outcome = { ok: false, code: "check", reason: refused };
      return;
    }
    // T-577: the bytes this decision is based on. Edits present in this
    // snapshot are preserved by the write below; a change after it refuses.
    const before = readConfigBytes(nodeRoot);
    const { state } = await loadProject(nodeRoot);
    await opts.afterSnapshot?.();
    const current = (state.config as unknown as Record<string, unknown>).orchestrator;
    if (typeof current === "string" && current !== "") {
      const canonical = current === orchestratorRoot ? orchestratorRoot : canonicalPointer(nodeRoot, current);
      if (canonical === orchestratorRoot) {
        outcome = { ok: true, orchestratorRoot, unchanged: true };
        return;
      }
      if (opts.refuseOther) {
        outcome = {
          ok: false,
          code: "other-root",
          current,
          reason: `this project already belongs to the orchestrator at ${current}; nothing was changed (run \`storybloq node link --force <path>\` here to move it)`,
        };
        return;
      }
    }
    if (readConfigBytes(nodeRoot) !== before) {
      outcome = { ok: false, code: "drift", reason: "the project's config changed while linking; nothing was written" };
      return;
    }
    await writeConfigUnlocked(
      { ...state.config, orchestrator: orchestratorRoot } as Config,
      nodeRoot,
    );
    outcome = { ok: true, orchestratorRoot, unchanged: false };
  });
  return outcome;
}

export type OrchestratorUnlinkResult =
  | { readonly ok: true; readonly unchanged: boolean }
  | { readonly ok: false; readonly reason: string; readonly code: "other-root" | "drift" | "check"; readonly current?: string };

/**
 * T-577 B: clear THIS project's upward pointer, under its own lock, through
 * the existing config write. An absent pointer is a no-op. With
 * `expectedRoot`, a pointer naming a different board is refused (unregister
 * from one root never detaches a node that belongs to another). The same
 * drift check as the write: edits present in the locked snapshot are
 * preserved; a change after it refuses with nothing written.
 */
export async function clearOrchestratorPointer(
  nodeRoot: string,
  opts: { expectedRoot?: string; checkInLock?: () => string | undefined; afterSnapshot?: () => Promise<void> | void } = {},
): Promise<OrchestratorUnlinkResult> {
  let outcome: OrchestratorUnlinkResult = { ok: false, code: "check", reason: "unlink did not complete" };
  await withProjectLock(nodeRoot, { strict: false }, async () => {
    const refused = opts.checkInLock?.();
    if (refused !== undefined) {
      outcome = { ok: false, code: "check", reason: refused };
      return;
    }
    const before = readConfigBytes(nodeRoot);
    const { state } = await loadProject(nodeRoot);
    await opts.afterSnapshot?.();
    const config = state.config as unknown as Record<string, unknown>;
    const current = config.orchestrator;
    if (current === undefined || current === null || current === "") {
      outcome = { ok: true, unchanged: true };
      return;
    }
    if (opts.expectedRoot !== undefined) {
      const canonical = typeof current === "string" ? canonicalPointer(nodeRoot, current) : undefined;
      if (canonical !== opts.expectedRoot) {
        outcome = { ok: false, code: "other-root", current: String(current), reason: `this project points at ${String(current)}, not at ${opts.expectedRoot}; its pointer was left as it is` };
        return;
      }
    }
    if (readConfigBytes(nodeRoot) !== before) {
      outcome = { ok: false, code: "drift", reason: "the project's config changed while unlinking; nothing was written" };
      return;
    }
    const { orchestrator: _dropped, ...rest } = config;
    await writeConfigUnlocked(rest as unknown as Config, nodeRoot);
    outcome = { ok: true, unchanged: false };
  });
  return outcome;
}
