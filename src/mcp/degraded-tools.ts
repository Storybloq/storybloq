/**
 * What a server offers when no project is found, and the swap to the full tool
 * set once one exists.
 *
 * In its own module so that a test can import it: `mcp/index.ts` is a program,
 * it starts a server when it is loaded and exports nothing (ISS-1524).
 */
import { realpathSync, existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { serverRegistryBinder } from "../autonomous/mcp-binding.js";

import { registerAllTools, registerHealthTool, registerSessionGuardTool, registerSessionIntelTool, registerSetupApplyTool } from "./tools.js";
import type { RegistrationContext } from "./registration-context.js";
import { withStrictToolSchemas } from "./strict-schemas.js";
import { initProject } from "../core/init.js";
import { startInboxWatcher } from "../channel/inbox-watcher.js";

/**
 * Bind this process to a project's server registry (T-450).
 *
 * The mechanism lives in `../autonomous/mcp-binding.js` so it can be imported
 * and tested without executing `main()`. Exported because it is called at two
 * distinct moments: at startup by the entry, and in this module after a
 * `storybloq_init` that creates the project in a server that began in degraded
 * mode. Missing the second would leave a server stamping its pid on guide calls
 * while absent from the registry, so it could never be recognized as a live
 * successor until the client restarted.
 */
export function bindServerRegistry(root: string | null | undefined): void {
  serverRegistryBinder.bind(root);
}

/**
 * Degraded-mode tools: registered when no .story/ project is found.
 * Provides storybloq_init to bootstrap a project, then dynamically
 * swaps to the full tool set via registerAllTools.
 *
 * `root` is injectable for tests only; production always passes nothing and the
 * handlers resolve the cwd themselves, exactly as before.
 */
export function registerDegradedTools(rawServer: McpServer, root?: string, ctx?: RegistrationContext): void {
  // ISS-892: the degraded surface gets the same strict-argument shim as the full
  // one. storybloq_init writes to disk, so a dropped unknown key here has the
  // same consequence it has anywhere else.
  const server = withStrictToolSchemas(rawServer);

  const degradedStatus = server.registerTool("storybloq_status", {
    description: "Project summary -- returns guidance if no .story/ project found",
    inputSchema: {
      format: z.enum(["md", "json"]).optional().describe("Output format (default: md)"),
    },
  }, (args) => Promise.resolve({
    content: [{
      type: "text" as const,
      text: args.format === "json"
        ? JSON.stringify({
            version: 1,
            error: {
              code: "not_found",
              message: "No .story/ project found. Use storybloq_init to create one, or navigate to a directory with .story/.",
            },
          }, null, 2)
        : "No .story/ project found. Use storybloq_init to create one, or navigate to a directory with .story/.",
    }],
    isError: true,
  }));

  // T-446: the session guard is available in degraded mode too. This is the
  // no-project case, which is exactly where the skill runs Step 0.5 first.
  //
  // The handle is captured because `registerAllTools` registers the same name.
  // Leaving this one in place makes the post-init swap throw on a duplicate
  // registration, which lands in the catch below and re-registers the degraded
  // surface -- stranding the user in degraded mode after a SUCCESSFUL init.
  const degradedGuard = registerSessionGuardTool(server, root ?? process.cwd());
  // T-499: session intel answers without a project (transcript-only), so it
  // is part of the degraded surface too and is swapped out with the rest.
  const degradedIntel = registerSessionIntelTool(server, null);
  // T-502: the health check is in the degraded set for the same reason, and
  // more sharply: a user with no `.story/` yet is exactly the one running a
  // stale CLI with no review bridge and no idea of it. `launchDir` is the
  // directory THIS server was started in, captured once by `main`.
  const degradedLaunchDir = ctx?.launchDir ?? realpathSync(process.cwd());
  const degradedHealth = registerHealthTool(server, null, degradedLaunchDir);

  // T-538: the setup engine creates the project itself, so it is in the
  // degraded surface; once a run has published `.story/config.json` the server
  // swaps to the full surface exactly as after init.
  let swapped = false;
  const degradedSetupApply = registerSetupApplyTool(server, degradedLaunchDir, async () => {
    if (swapped || !existsSync(join(degradedLaunchDir, ".story", "config.json"))) return;
    if (await swapToFullSurface(degradedLaunchDir) === null) await startWatcher(degradedLaunchDir);
  });

  /**
   * Swaps the degraded tools for the full set at `projectRoot`. Returns null
   * on success, or the failure message after re-registering the degraded
   * surface so the server is never left toolless.
   */
  async function swapToFullSurface(projectRoot: string): Promise<string | null> {
    swapped = true;
    try {
      degradedStatus.remove();
      degradedInit.remove();
      degradedGuard.remove();
      degradedIntel.remove();
      degradedHealth.remove();
      degradedSetupApply.remove();
      // The inspected directory does NOT change on init: it is where this
      // server was launched, which an init does not move.
      registerAllTools(server, projectRoot, { launchDir: degradedLaunchDir });
      // T-450: this server now serves a project it did not know about at
      // startup. Without binding here it would stamp its pid on guide calls
      // while staying absent from that project's registry, so it could never
      // be seen as a live successor until the client restarted.
      bindServerRegistry(projectRoot);
      // Explicit tool-list-changed notification after the full swap. Each
      // underlying registerTool / remove call already emits its own
      // notification, but firing 49 notifications in rapid succession can
      // cause some MCP clients (notably Claude Code app) to miss the
      // coalesced final state. One final explicit notification is a
      // belt-and-suspenders signal that the tool list is now complete
      // so the client can do a single clean refetch.
      try {
        server.sendToolListChanged();
      } catch (notifyErr: unknown) {
        process.stderr.write(`storybloq: sendToolListChanged after init failed (non-fatal): ${notifyErr instanceof Error ? notifyErr.message : String(notifyErr)}\n`);
      }
      return null;
    } catch (swapErr: unknown) {
      const message = swapErr instanceof Error ? swapErr.message : String(swapErr);
      process.stderr.write(`storybloq: tool-swap failed after init: ${message}\n`);
      // Re-register degraded tools so the server isn't completely toolless.
      // The project was created -- user can restart for full access.
      try { registerDegradedTools(server, undefined, { launchDir: degradedLaunchDir }); } catch { /* best effort */ }
      return message;
    }
  }

  // Start inbox watcher separately -- failure here should not roll back tools.
  async function startWatcher(projectRoot: string): Promise<void> {
    try {
      await startInboxWatcher(projectRoot, server);
    } catch (watchErr: unknown) {
      process.stderr.write(`storybloq: inbox watcher failed after init: ${watchErr instanceof Error ? watchErr.message : String(watchErr)}\n`);
    }
  }

  const degradedInit = server.registerTool("storybloq_init", {
    description: "Initialize a new .story/ project in the current directory",
    inputSchema: {
      name: z.string().describe("Project name"),
      type: z.string().optional().describe("Project type (e.g. npm, macapp, cargo, generic)"),
      language: z.string().optional().describe("Primary language (e.g. typescript, swift, rust)"),
    },
  }, async (args) => {
    let result;
    try {
      const projectRoot = realpathSync(process.cwd());
      result = await initProject(projectRoot, {
        name: args.name,
        type: args.type,
        language: args.language,
        phases: [],
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { content: [{ type: "text" as const, text: `[init_error] ${msg}` }], isError: true };
    }

    // Swap degraded tools for full tool set. Separate from the init so a swap
    // failure doesn't mask the successful init or strand the server toolless.
    if (await swapToFullSurface(result.root) !== null) {
      return { content: [{ type: "text" as const, text: `Initialized .story/ project "${args.name}" at ${result.root}\n\nWarning: tool registration failed. Restart the MCP server for full tool access.` }] };
    }

    await startWatcher(result.root);

    process.stderr.write(`storybloq: initialized at ${result.root}\n`);

    const lines = [
      `Initialized .story/ project "${args.name}" at ${result.root}`,
      `Created: ${result.created.join(", ")}`,
    ];
    if (result.warnings.length > 0) {
      lines.push(`Warnings: ${result.warnings.join("; ")}`);
    }
    lines.push("", "The full storybloq tool set is now registered. If your MCP client still only shows storybloq_init + storybloq_status, the tool-list-changed notification was missed -- either retry the first post-init tool call (some clients refetch on error) or restart the MCP client. Use storybloq_phase_create to add phases and storybloq_ticket_create to add tickets.");
    return { content: [{ type: "text" as const, text: lines.join("\n") }] };
  });
}
