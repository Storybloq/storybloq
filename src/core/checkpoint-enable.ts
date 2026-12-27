/**
 * T-537: `checkpoint enable`, the one step that turns owner checkpoints on.
 * It stamps config schemaVersion 4, which older CLIs refuse and older Mac
 * builds open read-only, so nothing a pre-checkpoint build writes can drop a
 * checkpoint. Any project can enable: non-team and non-git ledgers are only
 * stamped. A team ledger merges through git, so there enable first proves
 * this clone merges checkpoints with a checkpoint driver (v4, or T-486's v5),
 * registered exactly as setup generates it, then writes the tracked
 * `-merge` block that makes every unconfigured clone conflict instead of
 * merging, and only then stamps. Each step is idempotent and the progress is
 * recorded in config, so an interrupted enable is finished by running it
 * again.
 *
 * T-538: `--immutable-evidence` is the same operation with target schema 5
 * (IMMUTABLE_EVIDENCE_SCHEMA_VERSION), for team and non-team projects alike;
 * on a team clone the binary git would run must also report schema 5. No
 * enable ever lowers the version a project already has.
 */
import { execFile, execFileSync } from "node:child_process";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { Config } from "../models/config.js";
import { CliValidationError } from "../cli/helpers.js";
import { CHECKPOINT_SCHEMA_VERSION, IMMUTABLE_EVIDENCE_SCHEMA_VERSION } from "./errors.js";
import { filesNotInHead, type FilesNotInHead, type HeadNotChecked } from "./board-git-state.js";
import { activeBoardWriteContext, recordCommittedTogether, recordPrimaryTarget } from "./board-write-recorder.js";
import { withProjectLock, writeConfigUnlocked } from "./project-loader.js";
import {
  CHECKPOINT_MERGE_DRIVERS,
  MERGE_DRIVER_CONTRACTS,
  MERGE_DRIVER_V5_NAME,
  attributesFileProblem,
  effectiveMergeDriver,
  registeredMergeDriverCommand,
  writeCheckpointGitattributes,
} from "./team-setup.js";
import { MERGE_DRIVER_PROTOCOL } from "../cli/commands/merge-driver.js";

const execFileAsync = promisify(execFile);

/** The ledger paths whose effective driver proves a clone's setup: a ticket, an issue and the config. */
export const CHECKPOINT_PROBE_PATHS = ["tickets/t-checkpointprobe.json", "issues/i-checkpointprobe.json", "config.json"] as const;

/** Where an enable stands, recorded in config under `checkpointEnable`. */
export type CheckpointEnableStep = "attributes" | "complete";

export interface CheckpointEnableResult {
  readonly status: "enabled" | "already";
  /** Whether the team path ran (validation, tracked block) or only the stamp. */
  readonly team: boolean;
}

/** What enable asks of the world, injectable so the refusal paths are testable without a real binary. */
export interface CheckpointEnableDeps {
  /** The JSON `storybloq merge-driver --protocol <protocol> --capabilities` prints for the binary git would run, or null. */
  capabilities(gitRoot: string, protocol: number): Promise<unknown>;
  /** Test seam: runs after the unlocked decision and before the final lock that re-checks it. */
  afterDecision?(root: string): Promise<void>;
  /** Test seam: runs when the new text of the attributes file is ready, before the last look at what is at its name. */
  beforeAttributes?(root: string): Promise<void>;
}

export const defaultEnableDeps: CheckpointEnableDeps = {
  async capabilities(gitRoot, protocol) {
    try {
      const { stdout } = await execFileAsync("storybloq", ["merge-driver", "--protocol", String(protocol), "--capabilities"], { cwd: gitRoot, timeout: 10_000 });
      return JSON.parse(stdout.trim()) as unknown;
    } catch {
      return null;
    }
  },
};

/**
 * The repository `root` sits in, or null only when git itself answers that
 * it is not in one. A git that cannot run, times out or is refused access
 * leaves that unknown, and a team ledger in a repository must not be stamped
 * without its merge setup, so enable refuses and writes nothing.
 */
function gitRootOf(root: string): string | null {
  try {
    const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 10_000, env: { ...process.env, LC_ALL: "C" },
    }).trim();
    if (top) return top;
    throw new Error("git printed no repository root");
  } catch (err) {
    const e = err as { status?: number | null; signal?: string | null; code?: string; stderr?: unknown; message?: string };
    const stderr = typeof e.stderr === "string" ? e.stderr : "";
    if (e.status === 128 && /not a git repository/i.test(stderr)) return null;
    const why = e.code === "ENOENT" ? "git is not on PATH"
      : e.code === "ETIMEDOUT" ? "git timed out"
      : e.signal ? `git was stopped by ${e.signal}`
      : typeof e.status === "number" ? `git exited ${e.status}: ${stderr.trim().split("\n")[0] || "no message"}`
      : (e.message ?? String(err));
    throw new CliValidationError(
      "io_error",
      `Cannot enable owner checkpoints: this is a team ledger and git could not tell whether it is in a repository (${why}). ` +
        "A team ledger in a repository needs its merge setup checked before the stamp, so nothing was written. Make git runnable here, then enable again.",
    );
  }
}

/**
 * The driver git resolves for each probe path of the ledger at `storyDir`, in
 * CHECKPOINT_PROBE_PATHS order; null where it is unset or unknowable. Shared
 * by enable and `team doctor`.
 */
export function checkpointMergeDrivers(storyDir: string): { path: string; driver: string | null }[] {
  const root = dirname(storyDir);
  return CHECKPOINT_PROBE_PATHS.map((p) => {
    const path = `${basename(storyDir)}/${p}`;
    return { path, driver: effectiveMergeDriver(root, path) };
  });
}

/**
 * What stands between this clone and merging checkpoints, short of asking
 * the binary: probe paths git merges with a non-checkpoint driver, and each
 * checkpoint driver in use whose registration is not exactly the contract.
 * The registration must hold both in the clone's local config (where setup
 * writes it) and in git's effective view, so a worktree or other override
 * cannot run something else (T-486 A8-1). Shared by enable and `team doctor`.
 */
export function checkpointDriverProblems(storyDir: string, gitRoot: string): {
  wrongAttributes: { path: string; driver: string | null }[];
  registrationProblems: string[];
  protocols: number[];
} {
  const wrongAttributes: { path: string; driver: string | null }[] = [];
  const names = new Set<string>();
  for (const probe of checkpointMergeDrivers(storyDir)) {
    if (probe.driver !== null && CHECKPOINT_MERGE_DRIVERS.includes(probe.driver)) names.add(probe.driver);
    else wrongAttributes.push(probe);
  }
  // With no checkpoint driver in use yet, the one setup would select is the one to check.
  if (names.size === 0) names.add(MERGE_DRIVER_V5_NAME);
  const registrationProblems: string[] = [];
  const protocols: number[] = [];
  for (const name of names) {
    const contract = MERGE_DRIVER_CONTRACTS.get(name)!;
    const local = registeredMergeDriverCommand(gitRoot, name, "local");
    if (local.kind !== "present") {
      registrationProblems.push(`the ${name} merge driver is not registered in this clone`);
      continue;
    }
    if (local.command.trim() !== contract.command) {
      registrationProblems.push(`the ${name} merge driver runs "${local.command.trim()}", expected "${contract.command}"`);
      continue;
    }
    const effective = registeredMergeDriverCommand(gitRoot, name);
    if (effective.kind !== "present" || effective.command.trim() !== contract.command) {
      const runs = effective.kind === "present" ? `"${effective.command.trim()}"` : "nothing readable";
      registrationProblems.push(`git runs ${runs} for the ${name} merge driver here, overriding this clone's registration (expected "${contract.command}")`);
      continue;
    }
    protocols.push(contract.protocol!);
  }
  return { wrongAttributes, registrationProblems, protocols };
}

/**
 * What the storybloq binary git would run lacks: asked once per protocol a
 * registration in use requires, or for the current one when none is
 * registered, so an old binary is named too. Empty when every answer has
 * owner checkpoints and reads `minSchemaVersion`. Shared by enable and
 * `team doctor`.
 */
export async function checkpointBinaryProblems(
  gitRoot: string,
  protocols: readonly number[],
  deps: CheckpointEnableDeps,
  minSchemaVersion: number = CHECKPOINT_SCHEMA_VERSION,
): Promise<string[]> {
  const problems: string[] = [];
  for (const protocol of protocols.length > 0 ? protocols : [MERGE_DRIVER_PROTOCOL]) {
    const caps = await deps.capabilities(gitRoot, protocol);
    const record = typeof caps === "object" && caps !== null ? (caps as Record<string, unknown>) : {};
    if (record.protocol !== protocol || record.checkpoints !== true || typeof record.maxSchemaVersion !== "number" || record.maxSchemaVersion < CHECKPOINT_SCHEMA_VERSION) {
      problems.push(`the storybloq binary git would run does not answer \`merge-driver --protocol ${protocol} --capabilities\` with owner checkpoints (it predates them, or is not on PATH)`);
    } else if (record.maxSchemaVersion < minSchemaVersion) {
      problems.push(`the storybloq binary git would run reads schema ${record.maxSchemaVersion} at most, not ${minSchemaVersion} (it predates immutable checkpoint evidence)`);
    }
  }
  return problems;
}

/** Every reason this clone cannot merge checkpoints yet; empty when it can. Reads only. */
export async function checkpointMergeProblems(
  root: string,
  gitRoot: string,
  deps: CheckpointEnableDeps,
  minSchemaVersion: number = CHECKPOINT_SCHEMA_VERSION,
): Promise<string[]> {
  const { wrongAttributes, registrationProblems, protocols } = checkpointDriverProblems(join(root, ".story"), gitRoot);
  const problems = [...registrationProblems, ...(await checkpointBinaryProblems(gitRoot, protocols, deps, minSchemaVersion))];
  for (const { path, driver } of wrongAttributes) {
    problems.push(`git merges ${path} with ${driver ?? "no driver"}, not ${CHECKPOINT_MERGE_DRIVERS.join(" or ")}`);
  }
  return problems;
}

function stepRecord(step: CheckpointEnableStep): { step: CheckpointEnableStep; at: string } {
  return { step, at: new Date().toISOString() };
}

/**
 * T-538 S2: the non-team enable stamp as a pure step, so a caller already
 * holding the lock (the setup engine) can commit it with its own writes.
 * `already` when the config is at `target` or above with a completed enable;
 * otherwise the config stamped at max(current, target), enable complete.
 * A team ledger's enable stays with the public `enableCheckpoints`.
 */
export function enableCheckpointsStampUnlocked(
  config: Config,
  target: number,
): { status: "already" } | { status: "stamp"; config: Config } {
  const current = config.schemaVersion;
  if (current !== undefined && current >= target && config.checkpointEnable?.step === "complete") return { status: "already" };
  return { status: "stamp", config: { ...config, schemaVersion: Math.max(current ?? 0, target), checkpointEnable: stepRecord("complete") } };
}

/** ISS-1561: the files an enable writes and commits, by their names in `.story/`. */
const enableFiles = (team: boolean): string[] => ["config.json", ...(team ? [".gitattributes"] : [])];

/**
 * ISS-1561: for a call with the commit option that found checkpoints enabled:
 * what an enable commits, this call did not write, and HEAD does not hold as
 * it is on disk. An earlier enable may have been refused by git, or made
 * without the option, and "already enabled" alone would hide that.
 */
export async function enabledNotInHead(root: string, result: CheckpointEnableResult): Promise<FilesNotInHead | HeadNotChecked | null> {
  const context = activeBoardWriteContext();
  if (result.status !== "already" || context?.commit !== true) return null;
  return filesNotInHead(join(resolve(root), ".story"), enableFiles(result.team), "docs(story): config enabled", new Set(context.targets.keys()));
}

/** How many times enable re-decides when the config's team mode changed under it. */
const DECISION_ATTEMPTS = 3;

export interface CheckpointEnableOptions {
  /** T-538: enable immutable checkpoint evidence too, stamping schema 5. */
  readonly immutableEvidence?: boolean;
}

export async function enableCheckpoints(
  root: string,
  deps: CheckpointEnableDeps = defaultEnableDeps,
  opts: CheckpointEnableOptions = {},
): Promise<CheckpointEnableResult> {
  const target = opts.immutableEvidence === true ? IMMUTABLE_EVIDENCE_SCHEMA_VERSION : CHECKPOINT_SCHEMA_VERSION;
  const what = opts.immutableEvidence === true ? "immutable checkpoint evidence" : "owner checkpoints";
  const storyDir = join(resolve(root), ".story");
  for (let attempt = 0; attempt < DECISION_ATTEMPTS; attempt++) {
    let teamEnabled = false;
    // The driver must read the schema the stamp keeps, which is the project's
    // own when it is already above the target (a plain enable keeps 5).
    let required: number = target;
    await withProjectLock(root, { strict: false }, async ({ state }) => {
      teamEnabled = state.config.team?.enabled === true;
      required = Math.max(state.config.schemaVersion ?? 0, target);
    });
    const gitRoot = teamEnabled ? gitRootOf(root) : null;
    const team = teamEnabled && gitRoot !== null;
    // Validation runs a subprocess, so it runs outside the lock; the lock
    // below re-reads the inputs it decided on and starts over if they moved.
    const problems = team ? await checkpointMergeProblems(root, gitRoot!, deps, required) : [];
    await deps.afterDecision?.(root);

    let result: CheckpointEnableResult | "moved" = "moved";
    await withProjectLock(root, { strict: false }, async ({ state }) => {
      if ((state.config.team?.enabled === true) !== teamEnabled) return;
      if (team && Math.max(state.config.schemaVersion ?? 0, target) > required) return;
      const current = state.config.schemaVersion;
      const done = current !== undefined && current >= target && state.config.checkpointEnable?.step === "complete";
      const stamp = Math.max(current ?? 0, target);
      if (!team) {
        const plain = enableCheckpointsStampUnlocked(state.config, target);
        if (plain.status === "already") { result = { status: "already", team }; return; }
        await writeConfigUnlocked(plain.config, root);
        result = { status: "enabled", team };
        return;
      }
      if (problems.length > 0) {
        throw new CliValidationError(
          "conflict",
          `Cannot enable ${what}: this clone cannot merge them yet. ${problems.map((p) => `- ${p}`).join(" ")} ` +
            "Run `storybloq team setup` (with a storybloq that supports owner checkpoints on PATH), then `storybloq team doctor`, then enable again. Nothing was written.",
        );
      }
      // ISS-1561: before the first write, and before the repair below. Git does not read an attributes file that is a
      // link, and a commit would hold only the link. The writer looks again, for one that appears after this.
      const problem = attributesFileProblem(storyDir);
      if (problem !== null) throw new CliValidationError("conflict", `Cannot enable ${what}: ${problem}, then enable again. Nothing was written.`);
      const beforeAttributes = async () => deps.beforeAttributes?.(root);
      if (done) {
        // A completed enable still repairs a tracked block someone removed or reordered.
        // ISS-1561: only that file was written, so only it is committed; the
        // config stays the record acted on, so the subject does not say the
        // attributes file was "enabled".
        if (await writeCheckpointGitattributes(storyDir, beforeAttributes)) {
          recordPrimaryTarget(join(storyDir, "config.json"));
          recordCommittedTogether([join(storyDir, ".gitattributes")]);
        }
        result = { status: "already", team };
        return;
      }
      const attributes = { ...state.config, checkpointEnable: stepRecord("attributes") };
      await writeConfigUnlocked(attributes, root);
      await writeCheckpointGitattributes(storyDir, beforeAttributes);
      await writeConfigUnlocked({ ...attributes, schemaVersion: stamp, checkpointEnable: stepRecord("complete") }, root);
      // ISS-1561: one commit holds both or there is none. The attributes file
      // counts even when this run left it as it was: an interrupted enable may
      // have written the block, and the stamp needs it in the same history.
      recordPrimaryTarget(join(storyDir, "config.json"));
      recordCommittedTogether(enableFiles(team).map((name) => join(storyDir, name)));
      result = { status: "enabled", team };
    });
    if (result !== "moved") return result;
  }
  throw new CliValidationError("conflict", `Cannot enable ${what}: the project's team mode or schema version kept changing while enable ran. Nothing was written; run it again.`);
}
