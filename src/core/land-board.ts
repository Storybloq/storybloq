/**
 * ISS-1503: the receipt board for `land --item`, shared by the CLI and the
 * storybloq_land MCP tool (moved here from src/mcp/land-tool.ts, ISS-1488).
 * The board is discovered from the landed repository with
 * STORYBLOQ_PROJECT_ROOT ignored, so neither the environment nor the caller's
 * current directory can send a receipt to another project's board.
 */
import { realpath } from "node:fs/promises";
import { sep } from "node:path";
import type { Runner } from "./land.js";
import { discoverProjectRoot } from "./project-root-discovery.js";

/**
 * Discovery walks upward past the repository, so a nested repository with no
 * board of its own would find an enclosing project's board, and a receipt
 * for a commit in one repository would land on an unrelated item. The board
 * must sit inside the selected repository's git root; otherwise the landing
 * holds at preflight (land turns a board error into its own hold) before any
 * push. The git call goes through land's asynchronous runner with its local
 * timeout and the sanitised land environment, so a stalled git never blocks
 * the server's event loop; a failure or timeout is a board error too.
 */
export async function resolveLandBoard(
  repo: string, env: NodeJS.ProcessEnv, runner: Runner, timeoutMs: number,
): Promise<string | null> {
  const board = discoverProjectRoot(repo, { ignoreEnv: true });
  // No board found is land's own case (it holds with its no-board reason).
  if (board === null) return null;
  const top = await runner({ cmd: "git", args: ["rev-parse", "--show-toplevel"], cwd: repo, env, timeoutMs });
  if (top.kind === "failed") {
    throw new Error(top.reason === "timeout"
      ? `board check: repository discovery timed out after ${timeoutMs} ms`
      : `board check: repository discovery failed (${top.reason})`);
  }
  if (top.code !== 0) throw new Error(`board check: repository root unknown for ${repo}`);
  const root = await realpath(top.stdout.toString("utf-8").trim());
  const real = await realpath(board);
  if (real !== root && !real.startsWith(root + sep)) {
    throw new Error(`board ${real} is outside the repository ${root}`);
  }
  return board;
}
