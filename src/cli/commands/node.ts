import { displayIdOf } from "../../core/resolver.js";
import { accessSync, realpathSync, constants, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { withProjectLock, writeConfigUnlocked } from "../../core/project-loader.js";
import { writeOrchestratorPointer } from "../../core/orchestrator-link.js";
import { nodesWithout, observeRelationship, registerNode, removalCheck, unregisterNode, type RegisterResult, type UnregisterHooks } from "../../core/node-register.js";
import { clearOrchestratorPointer } from "../../core/orchestrator-link.js";
import { activeBoardWriteContext } from "../../core/board-write-recorder.js";
import {
  NodeNameSchema,
  NodeSchema,
  NodeLinkSchema,
  PathSafetySchema,
  validateOrchestratorOverlay,
  RESERVED_NODE_NAMES,
} from "../../models/federation-config.js";
import type { Config } from "../../models/config.js";
import type { OutputFormat } from "../../models/types.js";
import { assertUpdateHasFields } from "../helpers.js";
import {
  formatError,
  successEnvelope,
  ExitCode,
} from "../../core/output-formatter.js";
import type { CommandContext, CommandResult } from "../types.js";

function expandTilde(p: string): string {
  if (p.startsWith("~/") || p === "~") {
    return join(homedir(), p.slice(1));
  }
  return p;
}

function resolveAndValidatePath(
  rawPath: string,
  orchestratorRoot: string,
): { ok: true; absolutePath: string } | { ok: false; reason: string } {
  const safetyResult = PathSafetySchema.safeParse(rawPath);
  if (!safetyResult.success) {
    return { ok: false, reason: safetyResult.error.issues[0]?.message ?? "Invalid path" };
  }

  const expanded = expandTilde(rawPath);
  const abs = resolve(orchestratorRoot, expanded);

  let real: string;
  try {
    real = realpathSync(abs);
  } catch {
    return { ok: false, reason: `Path does not exist: ${abs}` };
  }

  try {
    accessSync(real, constants.R_OK);
  } catch {
    return { ok: false, reason: `Path is not readable: ${real}` };
  }

  let orchReal: string;
  try {
    orchReal = realpathSync(orchestratorRoot);
  } catch {
    return { ok: false, reason: `Cannot resolve orchestrator path: ${orchestratorRoot}` };
  }
  if (real === orchReal) {
    return { ok: false, reason: "Path is the orchestrator itself (self-reference)" };
  }

  return { ok: true, absolutePath: real };
}

export interface NodeAddOptions {
  name: string;
  path: string;
  stack?: string;
  role?: string;
  kind?: string;
  summary?: string;
  dependsOn?: string[];
  links?: Array<{ to: string; via?: string }>;
}

export async function handleNodeAdd(
  opts: NodeAddOptions,
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const nameResult = NodeNameSchema.safeParse(opts.name);
  if (!nameResult.success) {
    return {
      output: formatError(
        "invalid_input",
        `Invalid node name "${opts.name}": ${nameResult.error.issues.map((i) => i.message).join(", ")}`,
        format,
      ),
      exitCode: ExitCode.USER_ERROR,
    };
  }

  if (RESERVED_NODE_NAMES.includes(opts.name)) {
    return {
      output: formatError("invalid_input", `Node name "${opts.name}" is reserved.`, format),
      exitCode: ExitCode.USER_ERROR,
    };
  }

  const pathResult = resolveAndValidatePath(opts.path, root);
  if (!pathResult.ok) {
    return {
      output: formatError("invalid_input", pathResult.reason, format),
      exitCode: ExitCode.USER_ERROR,
    };
  }

  for (const link of opts.links ?? []) {
    const linkResult = NodeLinkSchema.safeParse(link);
    if (!linkResult.success) {
      return {
        output: formatError(
          "invalid_input",
          `Invalid link: ${linkResult.error.issues.map((i) => i.message).join(", ")}`,
          format,
        ),
        exitCode: ExitCode.USER_ERROR,
      };
    }
  }

  const storedPath = pathResult.absolutePath;
  const nodeEntry: Record<string, unknown> = { path: storedPath };
  if (opts.stack) nodeEntry.stack = opts.stack;
  if (opts.role) nodeEntry.role = opts.role;
  if (opts.kind) nodeEntry.kind = opts.kind;
  if (opts.summary) nodeEntry.summary = opts.summary;
  if (opts.dependsOn && opts.dependsOn.length > 0) nodeEntry.dependsOn = opts.dependsOn;
  if (opts.links && opts.links.length > 0) nodeEntry.links = opts.links;

  const nodeParseResult = NodeSchema.safeParse(nodeEntry);
  if (!nodeParseResult.success) {
    return {
      output: formatError(
        "invalid_input",
        `Invalid node config: ${nodeParseResult.error.issues.map((i) => i.message).join(", ")}`,
        format,
      ),
      exitCode: ExitCode.USER_ERROR,
    };
  }

  let result!: CommandResult;
  await withProjectLock(root, { strict: false }, async ({ state }) => {
    const config = state.config as Record<string, unknown>;

    if (config.type !== "orchestrator") {
      result = {
        output: formatError(
          "invalid_input",
          "Node commands are only available on orchestrator projects. Use `storybloq init --type orchestrator` first.",
          format,
        ),
        exitCode: ExitCode.USER_ERROR,
      };
      return;
    }

    const nodes = (config.nodes as Record<string, unknown>) ?? {};
    if (Object.hasOwn(nodes, opts.name)) {
      result = {
        output: formatError(
          "conflict",
          `Node "${opts.name}" already exists. Remove it first or choose a different name.`,
          format,
        ),
        exitCode: ExitCode.USER_ERROR,
      };
      return;
    }

    const nodeKeys = new Set(Object.keys(nodes));
    for (const dep of opts.dependsOn ?? []) {
      if (!nodeKeys.has(dep)) {
        result = {
          output: formatError(
            "invalid_input",
            `dependsOn references non-existent node "${dep}". Add it first or add both in order.`,
            format,
          ),
          exitCode: ExitCode.USER_ERROR,
        };
        return;
      }
    }

    const updatedNodes = { ...nodes, [opts.name]: nodeEntry };
    const updatedConfig = { ...config, nodes: updatedNodes };

    const overlay = validateOrchestratorOverlay(updatedConfig);
    if (!overlay.valid) {
      result = {
        output: formatError(
          "invalid_input",
          `Validation failed: ${overlay.errors.join("; ")}`,
          format,
        ),
        exitCode: ExitCode.USER_ERROR,
      };
      return;
    }

    await writeConfigUnlocked(updatedConfig as Config, root);

    const warnings = overlay.warnings.length > 0
      ? `\nWarnings: ${overlay.warnings.join("; ")}`
      : "";

    // T-520: the node's own config needs an `orchestrator` back-pointer before
    // citations to root rulings resolve from it -- and this command does NOT
    // write it. The node is a separate git checkout, so writing there from here
    // would leave an uncommitted change in a working tree its owner did not
    // touch. The command is printed for them to run instead.
    const linkHint = `Run \`storybloq node link ${root}\` in ${storedPath} so citations to rulings on this board resolve from that node.`;
    if (format === "json") {
      result = {
        output: JSON.stringify(
          successEnvelope({ name: opts.name, path: storedPath, warnings: overlay.warnings, linkCommand: `storybloq node link ${root}` }),
          null,
          2,
        ),
      };
    } else {
      result = {
        output: `Added node "${opts.name}" (${storedPath})${warnings}\n${linkHint}`,
      };
    }
  });

  return result;
}

export interface NodeLinkOptions {
  /** Absent means "revalidate and rewrite whatever is already recorded". */
  orchestrator?: string;
  /** T-577: replace a pointer that names a DIFFERENT orchestrator (refused without it). */
  force?: boolean;
}

/**
 * T-520: turn the path the user TYPED into one this command can act on.
 *
 * A path given at a shell is relative to the shell's directory, not to the
 * project it happens to be inside. From `node/src/` the whole point of
 * `storybloq node link ../../orchestrator` is that it names the directory two
 * up from THERE, and resolving it against the node root instead would either
 * error with a path the user never typed or, where a directory happens to
 * exist at both readings, record the wrong board.
 *
 * `node add` resolves its `--path` against the project root and is left
 * alone: changing it would move an existing command's argument out from under
 * anyone scripting it. Both commands store an absolute realpath, so nothing
 * downstream depends on either base, and a new command has no reason to
 * inherit the trap.
 *
 * Note what is NOT resolved here: the pointer already recorded in the node's
 * config, which `handleNodeLink` falls back to when no argument is given. That
 * one is root-relative on purpose, because it is read back by
 * `resolveOrchestratorRoot` in sessions that have no idea what directory it
 * was written from. The two bases differ because the two paths have different
 * authors.
 *
 * A leading tilde is passed through untouched rather than expanded here:
 * `resolve()` would turn `~/orch` into `<cwd>/~/orch`, and `resolveNodePath`
 * already expands it correctly further down. Two copies of that expansion is
 * how two copies drift.
 */
export function resolveOrchestratorArg(raw: unknown, cwd: string): string | undefined {
  if (typeof raw !== "string" || raw.trim() === "") return undefined;
  if (raw.startsWith("~")) return raw;
  return resolve(cwd, raw);
}

/**
 * T-520: record which orchestrator THIS project belongs to.
 *
 * Deliberately run FROM THE NODE, by whoever owns that checkout. The
 * orchestrator knows every node's path and could write this itself in one
 * sweep, and that is exactly what it must not do: a node is a separate git
 * repository, so the sweep would leave an uncommitted config change in
 * somebody else's working tree that they did not make. `node add` prints this
 * command instead of running it.
 *
 * This is also the BACKFILL. `config.orchestrator` was declared but never
 * written, so every federation that predates this feature has no pointer and
 * no upward citation resolution until this is run once per node.
 *
 * Unlike every other command in this file, it is NOT orchestrator-only: it is
 * the one node-side federation command, and requiring an orchestrator config
 * here would make it impossible to run where it is meant to be run.
 */
export async function handleNodeLink(
  opts: NodeLinkOptions,
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const config = readConfigForLink(root);
  const target = opts.orchestrator ?? (typeof config?.orchestrator === "string" ? config.orchestrator : undefined);
  if (!target) {
    return {
      output: formatError(
        "invalid_input",
        "No orchestrator recorded and none given. Run this from the node with the orchestrator's path: storybloq node link <path>",
        format,
      ),
      exitCode: ExitCode.USER_ERROR,
    };
  }

  const result = await writeOrchestratorPointer(root, target, { refuseOther: opts.force !== true });
  if (!result.ok) {
    return { output: formatError("invalid_input", result.reason, format), exitCode: ExitCode.USER_ERROR };
  }
  if (format === "json") {
    return {
      output: JSON.stringify(
        successEnvelope({ orchestrator: result.orchestratorRoot, unchanged: result.unchanged }),
        null,
        2,
      ),
    };
  }
  return {
    output: result.unchanged
      ? `Already linked to orchestrator ${result.orchestratorRoot}.`
      : `Linked to orchestrator ${result.orchestratorRoot}. Citations to rulings on that board now resolve from here.`,
  };
}

function readConfigForLink(root: string): Record<string, unknown> | null {
  try {
    return JSON.parse(
      readFileSync(join(root, ".story", "config.json"), "utf-8"),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface NodeRegisterOptions {
  path: string;
  as?: string;
}

const TWO_WRITES_NOTE =
  "Registration performs two separate writes to two boards (the root's registry, then the node's pointer) and is not atomic: it can leave a partial state, which running register again completes.";

const STATE_TEXT: Record<RegisterResult["state"], string> = {
  registered: "registered: the root lists the node and the node points here",
  "root-only": "root-only: the root lists the node; the node does not point here yet (the root reads down, the node does not read up)",
  "node-only": "node-only: the node points here but the root does not list it",
  "not-registered": "not registered: the root does not list the node",
  unknown: "unknown: the final state could not be read",
};

/**
 * T-577: register a repository as a node of this root and link its pointer
 * back, as two separate writes (see core/node-register.ts). Exit 0 only when
 * the observed final state is registered; otherwise the exact state and the
 * commands that finish or undo it.
 */
export async function handleNodeRegister(
  opts: NodeRegisterOptions,
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  const outcome = await registerNode(root, opts.path, opts.as !== undefined ? { as: opts.as } : {});
  if (!("steps" in outcome)) {
    return { output: formatError("invalid_input", `Nothing registered: ${outcome.refused}`, format), exitCode: ExitCode.USER_ERROR };
  }
  const r = outcome;
  const exitCode = r.ok ? ExitCode.OK : ExitCode.USER_ERROR;
  // W5: a partial registration exits non-zero, so --commit makes no commit;
  // say so rather than leave the root's change silently uncommitted.
  const uncommitted = !r.ok && activeBoardWriteContext()?.commit === true && r.steps.root.outcome === "added";
  const UNCOMMITTED = "--commit was requested but registration is incomplete, so nothing was committed: the root's registry change is left uncommitted in this repository.";
  if (format === "json") {
    const data = {
      name: r.name,
      node: r.node,
      root: r.root,
      steps: r.steps,
      observed: r.observed,
      membership: r.membership,
      state: r.state,
      identity: r.identity,
      remaining: r.remaining,
      partial: !r.ok,
      ...(uncommitted ? { commit: { requested: true, made: false, reason: UNCOMMITTED } } : {}),
      nodeFilesWritten: r.nodeFilesWritten,
      ...(r.ok ? {} : { finish: r.finish, undo: r.undo }),
      note: TWO_WRITES_NOTE,
    };
    return { output: JSON.stringify(successEnvelope(data), null, 2), exitCode };
  }
  const lines: string[] = [
    r.ok ? `Registered node "${r.name}" (${r.node}).` : `Registration of "${r.name}" (${r.node}) is NOT complete.`,
    `- Root step: ${r.steps.root.outcome}${r.steps.root.reason ? ` (${r.steps.root.reason})` : ""}`,
    `- Node step: ${r.steps.node.outcome}${r.steps.node.reason ? ` (${r.steps.node.reason})` : ""}`,
    `- Observed: ${STATE_TEXT[r.state]}${r.observed.detail ? ` [node: ${r.observed.relationship}, ${r.observed.detail}]` : ""}${r.membership.detail ? ` [root entry: ${r.membership.state}, ${r.membership.detail}]` : ""}`,
  ];
  if (r.nodeFilesWritten.length > 0) {
    lines.push(`- Written in the node's repository (not committed here; commit it there): ${r.nodeFilesWritten.join(", ")}`);
  }
  if (!r.ok) {
    lines.push(`- Remaining: ${r.remaining}`);
    if (r.finish.length > 0) lines.push("", "To finish:", ...r.finish.map((c) => `  ${c}`));
    if (r.undo.length > 0) lines.push("", "To undo:", ...r.undo.map((c) => `  ${c}`));
  }
  if (uncommitted) lines.push("", UNCOMMITTED);
  lines.push("", TWO_WRITES_NOTE);
  return { output: lines.join("\n"), exitCode };
}

export interface NodeUnregisterOptions {
  force?: boolean;
  prune?: boolean;
  rootOnly?: boolean;
}

const UNREGISTER_NOTE =
  "Unregistration performs two separate writes to two boards (the node's pointer, then the root's registry) and is not atomic: it can leave a partial state, which running unregister again completes.";

/**
 * T-577 B: unlink the node (when it points here), then remove the root's
 * entry. Exit 0 when nothing is registered any more, including when nothing
 * was registered to begin with.
 */
export async function handleNodeUnregister(
  name: string,
  opts: NodeUnregisterOptions,
  format: OutputFormat,
  root: string,
  /** Test seam: passed to unregisterNode (interleaving rows). */
  hooks: UnregisterHooks = {},
): Promise<CommandResult> {
  const outcome = await unregisterNode(root, name, opts, hooks);
  if (!("steps" in outcome)) {
    return { output: formatError("invalid_input", outcome.refused, format), exitCode: ExitCode.USER_ERROR };
  }
  const r = outcome;
  const exitCode = r.ok ? ExitCode.OK : ExitCode.USER_ERROR;
  const uncommitted = !r.ok && activeBoardWriteContext()?.commit === true;
  const UNCOMMITTED = "--commit was requested but unregistration is incomplete, so nothing was committed.";
  if (format === "json") {
    return {
      output: JSON.stringify(successEnvelope({
        name: r.name, root: r.root, node: r.node, nothingRegistered: r.nothingRegistered, steps: r.steps,
        observed: r.observed, membership: r.membership, partial: !r.ok, remaining: r.remaining,
        warnings: r.warnings, nodeFilesWritten: r.nodeFilesWritten, ...(r.ok ? {} : { finish: r.finish }),
        ...(uncommitted ? { commit: { requested: true, made: false, reason: UNCOMMITTED } } : {}),
        note: UNREGISTER_NOTE,
      }), null, 2),
      exitCode,
    };
  }
  if (r.nothingRegistered) return { output: `Nothing was registered under "${r.name}"; nothing changed.` };
  const lines = [
    r.ok ? `Unregistered node "${r.name}"${r.node ? ` (${r.node})` : ""}.` : `Unregistration of "${r.name}" is NOT complete.`,
    `- Node step: ${r.steps.node.outcome}${r.steps.node.reason ? ` (${r.steps.node.reason})` : ""}`,
    `- Root step: ${r.steps.root.outcome}${r.steps.root.reason ? ` (${r.steps.root.reason})` : ""}`,
    ...r.warnings.map((w) => `- Warning: ${w}`),
  ];
  if (r.nodeFilesWritten.length > 0) lines.push(`- Written in the node's repository (not committed here; commit it there): ${r.nodeFilesWritten.join(", ")}`);
  if (!r.ok) {
    lines.push(`- Remaining: ${r.remaining}`);
    if (r.finish.length > 0) lines.push("", "To finish:", ...r.finish.map((c) => `  ${c}`));
  }
  if (uncommitted) lines.push("", UNCOMMITTED);
  lines.push("", UNREGISTER_NOTE);
  return { output: lines.join("\n"), exitCode };
}

/** T-577 B: clear THIS project's orchestrator pointer (run in the node). */
export async function handleNodeUnlink(format: OutputFormat, root: string): Promise<CommandResult> {
  const r = await clearOrchestratorPointer(root);
  if (!r.ok) return { output: formatError("conflict", r.reason, format), exitCode: ExitCode.USER_ERROR };
  if (format === "json") return { output: JSON.stringify(successEnvelope({ unlinked: !r.unchanged, unchanged: r.unchanged }), null, 2) };
  return { output: r.unchanged ? "No orchestrator pointer recorded; nothing changed." : "Unlinked: this project no longer reads rulings from an orchestrator." };
}

export interface NodeRemoveOptions {
  force?: boolean;
  prune?: boolean;
}

export async function handleNodeRemove(
  name: string,
  opts: NodeRemoveOptions,
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  let result!: CommandResult;
  await withProjectLock(root, { strict: false }, async ({ state }) => {
    const config = state.config as Record<string, unknown>;

    if (config.type !== "orchestrator") {
      result = {
        output: formatError("invalid_input", "Node commands are only available on orchestrator projects.", format),
        exitCode: ExitCode.USER_ERROR,
      };
      return;
    }

    const nodes = (config.nodes as Record<string, unknown>) ?? {};
    if (!Object.hasOwn(nodes, name)) {
      result = {
        output: formatError("not_found", `Node "${name}" not found in orchestrator config.`, format),
        exitCode: ExitCode.USER_ERROR,
      };
      return;
    }

    // T-577 B: the eligibility rules are shared with `node unregister`.
    const check = removalCheck(nodes, state.tickets, name, opts);
    const { dependents, crossNodeRefs } = check;
    if (!check.ok) {
      result = { output: formatError("conflict", check.reason, format), exitCode: ExitCode.USER_ERROR };
      return;
    }
    const hasDependents = dependents.length > 0;
    const hasCrossNodeRefs = crossNodeRefs.length > 0;
    const updatedNodes = nodesWithout(nodes, name, opts.prune === true);
    const updatedConfig = { ...config, nodes: updatedNodes };
    await writeConfigUnlocked(updatedConfig as Config, root);

    const warnings: string[] = [];
    if (opts.prune && hasDependents) {
      warnings.push(`Cleaned dependsOn refs in: ${dependents.join(", ")}`);
    }
    if (hasCrossNodeRefs && opts.force) {
      warnings.push(`Dangling crossNodeBlockedBy refs remain in tickets: ${crossNodeRefs.map((r) => r.split(" -> ")[0]).join(", ")}`);
    }

    const warningText = warnings.length > 0 ? `\n${warnings.join("\n")}` : "";

    if (format === "json") {
      result = {
        output: JSON.stringify(successEnvelope({ name, removed: true, warnings }), null, 2),
      };
    } else {
      result = {
        output: `Removed node "${name}"${warningText}`,
      };
    }
  });

  return result;
}

export interface NodeUpdateOptions {
  path?: string;
  stack?: string;
  role?: string;
  kind?: string;
  summary?: string;
  dependsOn?: string[];
  clearDependsOn?: boolean;
  links?: Array<{ to: string; via?: string }>;
  clearLinks?: boolean;
}

export async function handleNodeUpdate(
  name: string,
  opts: NodeUpdateOptions,
  format: OutputFormat,
  root: string,
): Promise<CommandResult> {
  // Without this, a bare `node update <name>` printed `Updated node "x" ()` --
  // an empty change list -- at exit 0 with the config untouched (ISS-892).
  assertUpdateHasFields(
    opts as unknown as Record<string, unknown>,
    "node",
    "path, stack, role, kind, summary, dependsOn, clearDependsOn, links, clearLinks",
  );
  if (opts.path) {
    const pathResult = resolveAndValidatePath(opts.path, root);
    if (!pathResult.ok) {
      return {
        output: formatError("invalid_input", pathResult.reason, format),
        exitCode: ExitCode.USER_ERROR,
      };
    }
    opts.path = pathResult.absolutePath;
  }

  for (const link of opts.links ?? []) {
    const linkResult = NodeLinkSchema.safeParse(link);
    if (!linkResult.success) {
      return {
        output: formatError(
          "invalid_input",
          `Invalid link: ${linkResult.error.issues.map((i) => i.message).join(", ")}`,
          format,
        ),
        exitCode: ExitCode.USER_ERROR,
      };
    }
  }

  let result!: CommandResult;
  await withProjectLock(root, { strict: false }, async ({ state }) => {
    const config = state.config as Record<string, unknown>;

    if (config.type !== "orchestrator") {
      result = {
        output: formatError("invalid_input", "Node commands are only available on orchestrator projects.", format),
        exitCode: ExitCode.USER_ERROR,
      };
      return;
    }

    const nodes = (config.nodes as Record<string, unknown>) ?? {};
    if (!Object.hasOwn(nodes, name)) {
      result = {
        output: formatError("not_found", `Node "${name}" not found in orchestrator config.`, format),
        exitCode: ExitCode.USER_ERROR,
      };
      return;
    }

    const existing = { ...(nodes[name] as Record<string, unknown>) };

    if (opts.path !== undefined) existing.path = opts.path;
    if (opts.stack !== undefined) existing.stack = opts.stack;
    if (opts.role !== undefined) existing.role = opts.role;
    if (opts.kind !== undefined) existing.kind = opts.kind;
    if (opts.summary !== undefined) existing.summary = opts.summary;

    if (opts.clearDependsOn) {
      existing.dependsOn = [];
    } else if (opts.dependsOn !== undefined) {
      const nodeKeys = new Set(Object.keys(nodes));
      for (const dep of opts.dependsOn) {
        if (!nodeKeys.has(dep)) {
          result = {
            output: formatError("invalid_input", `dependsOn references non-existent node "${dep}".`, format),
            exitCode: ExitCode.USER_ERROR,
          };
          return;
        }
      }
      existing.dependsOn = opts.dependsOn;
    }

    if (opts.clearLinks) {
      delete existing.links;
    } else if (opts.links !== undefined) {
      existing.links = opts.links;
    }

    const nodeParseResult = NodeSchema.safeParse(existing);
    if (!nodeParseResult.success) {
      result = {
        output: formatError(
          "invalid_input",
          `Invalid node config: ${nodeParseResult.error.issues.map((i) => i.message).join(", ")}`,
          format,
        ),
        exitCode: ExitCode.USER_ERROR,
      };
      return;
    }

    const updatedNodes = { ...nodes, [name]: existing };
    const updatedConfig = { ...config, nodes: updatedNodes };

    const overlay = validateOrchestratorOverlay(updatedConfig);
    if (!overlay.valid) {
      result = {
        output: formatError("invalid_input", `Validation failed: ${overlay.errors.join("; ")}`, format),
        exitCode: ExitCode.USER_ERROR,
      };
      return;
    }

    await writeConfigUnlocked(updatedConfig as Config, root);

    const changes: string[] = [];
    if (opts.path !== undefined) changes.push("path");
    if (opts.stack !== undefined) changes.push("stack");
    if (opts.role !== undefined) changes.push("role");
    if (opts.kind !== undefined) changes.push("kind");
    if (opts.summary !== undefined) changes.push("summary");
    if (opts.clearDependsOn) changes.push("dependsOn (cleared)");
    else if (opts.dependsOn !== undefined) changes.push("dependsOn");
    if (opts.clearLinks) changes.push("links (cleared)");
    else if (opts.links !== undefined) changes.push("links");

    const warnings = overlay.warnings.length > 0
      ? `\nWarnings: ${overlay.warnings.join("; ")}`
      : "";

    if (format === "json") {
      result = {
        output: JSON.stringify(successEnvelope({ name, updated: changes, warnings: overlay.warnings }), null, 2),
      };
    } else {
      result = {
        output: `Updated node "${name}" (${changes.join(", ")})${warnings}`,
      };
    }
  });

  return result;
}

export function handleNodeList(ctx: CommandContext): CommandResult {
  const config = ctx.state.config as Record<string, unknown>;

  if (config.type !== "orchestrator") {
    // ISS-811: the LIST read path is benign on non-orchestrator projects.
    // Single-repo mode returns an empty node list plus a note, so cold
    // orchestrate Step 1 opens without an error. Write/mutating node paths
    // (add/remove/update, node_init) still error as before.
    const note = "not an orchestrator project; single-repo mode";
    if (ctx.format === "json") {
      return { output: JSON.stringify(successEnvelope({ nodes: [], note }), null, 2) };
    }
    return { output: "No federation nodes: not an orchestrator project (single-repo mode)." };
  }

  const nodes = (config.nodes as Record<string, Record<string, unknown>>) ?? {};
  const entries = Object.entries(nodes);
  // T-577: the link marker, from a bounded read-only read of each node's
  // pointer. Unreadable is "unknown", never "linked".
  let rootReal: string;
  try {
    rootReal = realpathSync(ctx.root);
  } catch {
    rootReal = ctx.root;
  }
  const linkOf = (node: Record<string, unknown>): string => {
    const p = typeof node.path === "string" ? node.path : "";
    if (p === "") return "unknown";
    let real: string;
    try {
      real = realpathSync(resolve(rootReal, expandTilde(p)));
    } catch {
      return "unknown";
    }
    const rel = observeRelationship(real, rootReal).relationship;
    return rel === "unlinked" ? "listed-but-unlinked" : rel;
  };

  if (entries.length === 0) {
    if (ctx.format === "json") {
      return { output: JSON.stringify(successEnvelope({ nodes: [] }), null, 2) };
    }
    return { output: "No nodes configured. Use `storybloq node add` to add nodes." };
  }

  if (ctx.format === "json") {
    const nodeList = entries.map(([name, node]) => ({
      name,
      path: node.path ?? "",
      stack: node.stack ?? "",
      role: node.role ?? "",
      health: node.health ?? "grey",
      dependsOn: Array.isArray(node.dependsOn) ? node.dependsOn : [],
      link: linkOf(node),
    }));
    return { output: JSON.stringify(successEnvelope({ nodes: nodeList }), null, 2) };
  }

  const lines: string[] = ["# Nodes", ""];
  const header = "| Name | Path | Stack | Role | Health | Depends On | Link |";
  const sep = "|------|------|-------|------|--------|------------|------|";
  lines.push(header, sep);

  for (const [name, node] of entries) {
    const path = (node.path as string) ?? "";
    const stack = (node.stack as string) ?? "";
    const role = (node.role as string) ?? "";
    const health = (node.health as string) ?? "grey";
    const deps = Array.isArray(node.dependsOn) ? (node.dependsOn as string[]).join(", ") : "";
    lines.push(`| ${name} | ${path} | ${stack} | ${role} | ${health} | ${deps} | ${linkOf(node)} |`);
  }

  return { output: lines.join("\n") };
}
