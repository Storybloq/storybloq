import { z } from "zod";
import type { McpServer, RegisteredTool, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";
import { runWithBoardWriteContext } from "../core/board-write-recorder.js";
import { COMMIT_PARAM_DESCRIPTION, MCP_COMMIT_PARAM_DESCRIPTION } from "../core/board-git-state.js";

import { WRITE_FAMILIES, type FamilyMember } from "./tool-profile.js";
import { strictInputSchema } from "./strict-schemas.js";
import { landReport, runLand } from "../core/land-run.js";
import { writeLandingReceipt } from "../cli/commands/land.js";
import type { LandToolCall } from "./land-tool.js";
import { successEnvelope } from "../core/output-formatter.js";
import { describeBinaryStaleness } from "../autonomous/binary-staleness.js";


/** ISS-1427 C1: the repositories this server has already shown the commit hint for (once per process per repository). */
const COMMIT_HINT_SHOWN = new WeakMap<object, Set<string>>();
function commitHintShown(server: object): Set<string> {
  let set = COMMIT_HINT_SHOWN.get(server);
  if (!set) { set = new Set(); COMMIT_HINT_SHOWN.set(server, set); }
  return set;
}
export { COMMIT_PARAM_DESCRIPTION, MCP_COMMIT_PARAM_DESCRIPTION };

/**
 * ISS-1107: the authoritative classification of MCP tools that write the board.
 *
 * A board write tool is registered through `registerWriteTool`, which adds the
 * optional `commit` argument, strips it before the handler sees it, and runs
 * the handler inside a per-call recorder so `runMcpWriteTool` can report the
 * git state of exactly the files written. A test parses tools.ts and fails on
 * any registration this file does not classify.
 */

/** Tools registered through `registerWriteTool`. */
export const BOARD_WRITE_TOOLS: readonly string[] = [
  "storybloq_snapshot",
  "storybloq_handover_create",
  "storybloq_ticket_create",
  "storybloq_ticket_update",
  "storybloq_ticket_meta_set",
  "storybloq_ticket_meta_unset",
  "storybloq_receipt_add",
  "storybloq_issue_create",
  "storybloq_issue_update",
  "storybloq_issue_append",
  "storybloq_issue_meta_set",
  "storybloq_issue_meta_unset",
  "storybloq_note_create",
  "storybloq_note_update",
  "storybloq_arrangement_coordinate",
  "storybloq_arrangement_create",
  "storybloq_arrangement_update",
  "storybloq_arrangement_rebind",
  "storybloq_ruling_create",
  "storybloq_ruling_supersede",
  "storybloq_ruling_propose",
  "storybloq_ruling_accept",
  "storybloq_ruling_withdraw",
  "storybloq_ruling_complete",
  "storybloq_ruling_expire",
  "storybloq_capability_add",
  "storybloq_capability_update",
  "storybloq_projection_write",
  "storybloq_term_add",
  "storybloq_term_update",
  "storybloq_gate_ack_create",
  "storybloq_gate_ack_contest",
  "storybloq_checkpoint_create",
  "storybloq_checkpoint_attach",
  "storybloq_checkpoint_resolve",
  "storybloq_checkpoint_change",
  "storybloq_checkpoint_evidence",
  "storybloq_checkpoint_reopen",
  "storybloq_checkpoint_retire",
  "storybloq_earmark_reserve",
  "storybloq_earmark_assign",
  "storybloq_earmark_release",
  "storybloq_lesson_create",
  "storybloq_lesson_update",
  "storybloq_lesson_reinforce",
  "storybloq_phase_create",
  "storybloq_node_init",
  "storybloq_node_add",
  "storybloq_node_update",
];

/**
 * 1.20 commit 0: write families. Each is registered with `server.registerTool`
 * and an inline handler that calls `dispatchWriteFamily`, which runs a member's
 * own registered board write tool (strict schema, recorder, `commit`). Every
 * member must itself be in BOARD_WRITE_TOOLS; the classification test checks it.
 */
export const BOARD_WRITE_FAMILIES: Readonly<Record<string, readonly string[]>> = Object.freeze(
  Object.fromEntries(WRITE_FAMILIES.map((f) => [f.name, f.actions.map((a) => f.prefix + a)])),
);

const REGISTERED_WRITE_TOOLS = new WeakMap<object, Map<string, FamilyMember>>();

/**
 * The board write tools registered on this server so far, by name: each one's
 * description, its strict input schema (built by `strictInputSchema` from the
 * very shape handed to `registerTool`, as the strict shim builds it) and the
 * very handler function handed to `registerTool`. Recorded here rather than
 * read back from the SDK's RegisteredTool so it works on any server, test
 * doubles included.
 */
export function registeredBoardWriteTools(server: McpServer): ReadonlyMap<string, FamilyMember> {
  // Keyed by the protocol server underneath, so the strict-schema proxy
  // registerAllTools registers through and the McpServer it wraps share one
  // record. A test double without one is keyed by itself.
  const key = (server as { server?: object }).server ?? server;
  let map = REGISTERED_WRITE_TOOLS.get(key);
  if (!map) {
    map = new Map();
    REGISTERED_WRITE_TOOLS.set(key, map);
  }
  return map;
}

/**
 * ISS-1488: board writes registered through `registerLandTool`, not
 * `registerWriteTool`. Their handler runs core runLand, which records the
 * receipt write and reports it, and they never take `commit`.
 */
export const LAND_WRITE_TOOLS: readonly string[] = ["storybloq_land"];

/**
 * Tools that call `runMcpWriteTool` for its envelope only. They get no
 * `commit` argument and never a Git line (no recorder is active for them).
 */
export const WRITE_ENVELOPE_EXEMPT: Readonly<Record<string, string>> = {
  storybloq_selftest: "integration smoke test: creates and deletes throwaway entities; reporting them would describe files that no longer exist",
};

/**
 * Inline handlers that call neither `runMcpReadTool` nor `runMcpWriteTool`,
 * each reviewed: none writes a board item file.
 */
export const MCP_CUSTOM_HANDLERS: Readonly<Record<string, string>> = {
  storybloq_session_report: "reads autonomous session state",
  storybloq_register_subprocess: "writes session-scoped subprocess state (gitignored sessions/)",
  storybloq_unregister_subprocess: "writes session-scoped subprocess state (gitignored sessions/)",
  storybloq_autonomous_guide: "drives the autonomous state machine; session state is gitignored, and its ledger writes are its own FINALIZE commit",
  storybloq_review_lenses_prepare: "prepares a review run under gitignored session state",
  storybloq_review_lenses_synthesize: "synthesizes a review run under gitignored session state",
  storybloq_review_lenses_judge: "judges a review run under gitignored session state",
  storybloq_session_guard: "read-only ownership verdict",
  storybloq_session_intel: "session intelligence read and presence state (gitignored)",
  storybloq_health: "read-only tooling check",
  storybloq_watch: "read-only window view; reads every board through the non-recovering loader",
  storybloq_device: "T-573: writes the machine-wide device registry outside every repository, never the board",
  storybloq_session_milestone: "records a milestone in gitignored session state",
  storybloq_setup_apply: "T-538 setup engine: on an existing .story/ it reports through the board-write recorder and reportBoardWrite inside handleSetupApply (as runBoardWrite does); the bootstrap path, before .story/ exists, reports only the engine's own lines",
  storybloq_setup_report: "read-only setup report",
  storybloq_setup_verify: "T-538 S3a-2 setup-verify: reports through the board-write recorder and reportBoardWrite inside handleSetupVerify (as runBoardWrite does), only after exit 0",
};

/**
 * Registrations whose handler is not an inline arrow or function expression,
 * each with a reason. Empty at ISS-1107: every registration is inline.
 */
export const AST_REVIEWED_FORMS: Readonly<Record<string, string>> = {};

/**
 * Registers a board write tool. The SDK calls a schema-less tool's callback
 * with `(extra)` and a schema tool's with `(args, extra)`; adding `commit`
 * gives every write tool a schema, so a handler that was registered without
 * one is still called with `(extra)` alone.
 */
export function registerWriteTool<InputArgs extends undefined | z.ZodRawShape = undefined>(
  server: McpServer,
  name: string,
  config: { title?: string; description?: string; inputSchema?: InputArgs; annotations?: ToolAnnotations },
  // The SDK callback parameters, with the result left to runMcpWriteTool's own type.
  handler: (...args: Parameters<ToolCallback<InputArgs>>) => unknown,
): RegisteredTool {
  const hadSchema = config.inputSchema !== undefined;
  const inputSchema = {
    ...(config.inputSchema ?? {}),
    commit: z.boolean().optional().describe(MCP_COMMIT_PARAM_DESCRIPTION),
  };
  const call = handler as unknown as (...args: unknown[]) => CallToolResult | Promise<CallToolResult>;
  const wrapped = async (args: unknown, extra: unknown): Promise<CallToolResult> => {
    const { commit, ...rest } = (args ?? {}) as Record<string, unknown>;
    const { value } = await runWithBoardWriteContext(name, commit === true, async () =>
      hadSchema ? call(rest, extra) : call(extra), { commitHint: { once: commitHintShown(server) } });
    return value;
  };
  const registered = server.registerTool(name, { ...config, inputSchema }, wrapped as never);
  (registeredBoardWriteTools(server) as Map<string, FamilyMember>).set(name, {
    description: config.description,
    inputSchema: strictInputSchema(inputSchema) as FamilyMember["inputSchema"],
    handler: wrapped,
  });
  return registered;
}

/**
 * ISS-1488: registers a land tool. Unlike `registerWriteTool` it adds no
 * `commit` argument (a plain landing leaves the receipt it writes
 * uncommitted; a close carries it in the closing commit it pushes) and it
 * renders no Markdown: the first content block is the JSON envelope the CLI
 * prints with `--format json`. The handler only builds the options; this
 * adapter runs core runLand, which records the receipt write in the
 * board-write recorder and reports it, and renders through the same
 * `landReport` as the CLI.
 *
 * A nonzero exit code (a hold, or a landing whose receipt was not written) is
 * an MCP error, as for every other write tool, but it still carries the whole
 * landing result: a receipt failure says `landed`, so a caller does not push
 * again. A throw is an MCP error with the JSON error envelope. The server's
 * stale-binary notice (ISS-1214) follows as a separate content block on every
 * outcome, so the envelope always parses.
 */
export function registerLandTool<InputArgs extends z.ZodRawShape>(
  server: McpServer,
  name: string,
  config: { title?: string; description?: string; inputSchema: InputArgs; annotations?: ToolAnnotations },
  handler: (args: z.objectOutputType<InputArgs, z.ZodTypeAny>) => Promise<LandToolCall>,
): RegisteredTool {
  const wrapped = async (args: unknown): Promise<CallToolResult> => {
    const notice = (): { type: "text"; text: string }[] => {
      const note = describeBinaryStaleness();
      return note ? [{ type: "text", text: note }] : [];
    };
    try {
      const call = await handler(args as z.objectOutputType<InputArgs, z.ZodTypeAny>);
      const run = await runLand(call.opts, { tool: name, gitEnv: call.gitEnv, writeReceipt: writeLandingReceipt });
      const content = [{ type: "text" as const, text: JSON.stringify(successEnvelope(landReport(run)), null, 2) }, ...notice()];
      return run.exitCode === 0 ? { content } : { content, isError: true };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      const text = JSON.stringify({ version: 1, error: { code: "io_error", message } }, null, 2);
      return { content: [{ type: "text", text }, ...notice()], isError: true };
    }
  };
  return server.registerTool(name, config, wrapped as never);
}
