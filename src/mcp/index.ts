#!/usr/bin/env node
/**
 * storybloq MCP server entry point.
 *
 * Provides MCP tools for querying and modifying .story/ project state.
 * Uses direct handler imports -- no subprocess spawning.
 * Stdio transport: reads JSON-RPC from stdin, writes to stdout.
 * All diagnostic output goes to stderr.
 *
 * Project root discovery:
 * - STORYBLOQ_PROJECT_ROOT env var (explicit, highest priority)
 * - CLAUDESTORY_PROJECT_ROOT env var (deprecated fallback)
 * - Walk-up from cwd to find .story/config.json
 * - If neither found, server starts in degraded mode with storybloq_init + error status
 */
import { captureStartupFingerprint } from "../autonomous/binary-staleness.js";
import { realpathSync, existsSync } from "node:fs";
import { resolve, join, isAbsolute } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { discoverProjectRoot } from "../core/project-root-discovery.js";
import { bindServerRegistry, registerDegradedTools } from "./degraded-tools.js";
import { registerAllTools } from "./tools.js";
import type { RegistrationContext } from "./registration-context.js";
import { startInboxWatcher, stopInboxWatcher } from "../channel/inbox-watcher.js";

const ENV_VAR = "STORYBLOQ_PROJECT_ROOT";
const LEGACY_ENV_VAR = "CLAUDESTORY_PROJECT_ROOT";
const CONFIG_PATH = ".story/config.json";

// Version injected at build time by tsup define
const version = process.env.STORYBLOQ_VERSION ?? "0.0.0-dev";

/**
 * Try to discover project root. Returns the root path or null.
 * Never exits -- the server stays alive even without a project.
 */
function tryDiscoverRoot(): string | null {
  const envRoot = process.env[ENV_VAR] ?? process.env[LEGACY_ENV_VAR];
  const envName = process.env[ENV_VAR] ? ENV_VAR : LEGACY_ENV_VAR;
  if (envRoot) {
    if (!isAbsolute(envRoot)) {
      process.stderr.write(`Warning: ${envName} must be an absolute path, got: ${envRoot}\n`);
      return null;
    }
    const resolved = resolve(envRoot);
    try {
      const canonical = realpathSync(resolved);
      if (existsSync(join(canonical, CONFIG_PATH))) {
        return canonical;
      }
      process.stderr.write(`Warning: No .story/config.json at ${canonical}\n`);
    } catch {
      process.stderr.write(`Warning: ${envName} path does not exist: ${resolved}\n`);
    }
    return null;
  }

  try {
    const root = discoverProjectRoot();
    return root ? realpathSync(root) : null;
  } catch {
    return null;
  }
}

async function main(): Promise<void> {
  // ISS-906: fingerprint the binary this process is actually running, once,
  // before anything else. Error paths later compare it against the disk to
  // establish "the server is stale; restart the client" POSITIVELY instead of
  // misreporting skew as a missing session. Capture happens regardless of
  // whether a .story/ root exists -- a stale server in degraded mode misleads
  // identically.
  captureStartupFingerprint();
  const root = tryDiscoverRoot();
  // T-502: the ONE capture of this server's launch directory. Claude Code
  // starts the server in the project directory, so this is where its
  // `.claude/settings*.json` and `.mcp.json` live -- which is a different
  // question from where the ledger is, and is answered once here rather than
  // re-read per call or captured at import time.
  const ctx: RegistrationContext = { launchDir: realpathSync(process.cwd()) };

  const server = new McpServer(
    { name: "storybloq", version },
    {
      instructions: root
        ? "Start with storybloq_status for a project overview, then storybloq_ticket_next for the highest-priority work, then storybloq_handover_latest for session context. On clients with multi-agent orchestration (background dynamic workflows or subagents), suggest the /story orchestrate working style for large backlogs rather than waiting to be asked (requires the storybloq skill)."
        : "No .story/ project found. Use storybloq_init to initialize a new project, or navigate to a directory with .story/.",
      capabilities: {
        experimental: {
          "claude/channel": {},
          "claude/channel/permission": {},
        },
      },
    },
  );

  if (root) {
    registerAllTools(server, root, ctx);
    await startInboxWatcher(root, server);
    process.stderr.write(`storybloq MCP server running (root: ${root})\n`);
  } else {
    registerDegradedTools(server, undefined, ctx);
    process.stderr.write("storybloq MCP server running (no project -- storybloq_init available)\n");
  }

  // Graceful shutdown: stop inbox watcher on process exit
  process.on("SIGINT", () => { stopInboxWatcher(); process.exit(0); });
  process.on("SIGTERM", () => { stopInboxWatcher(); process.exit(0); });

  // ISS-563: Process-level error handlers to prevent silent crashes.
  // Tool handlers have their own try/catch; these catch everything else
  // (escaped async errors, stream errors, SDK internals).
  //
  // After an uncaught exception Node process state is not guaranteed to be
  // reliable, so we log and exit cleanly. Special-case EPIPE (broken pipe
  // from Claude Code closing stdout) as a normal shutdown path.
  process.on("uncaughtException", (err) => {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EPIPE") {
      try { process.stderr.write("storybloq: stdout pipe broken (EPIPE), shutting down\n"); } catch { /* stderr may also be closed */ }
      try { stopInboxWatcher(); } catch { /* best effort */ }
      process.exit(0);
    }
    try { process.stderr.write(`storybloq: uncaught exception: ${err.message}\n`); } catch { /* stderr may also be closed */ }
    try { stopInboxWatcher(); } catch { /* best effort */ }
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    const code = reason instanceof Error ? (reason as NodeJS.ErrnoException).code : undefined;
    if (code === "EPIPE") {
      try { process.stderr.write("storybloq: stdout pipe broken (EPIPE), shutting down\n"); } catch { /* stderr may also be closed */ }
      try { stopInboxWatcher(); } catch { /* best effort */ }
      process.exit(0);
    }
    const msg = reason instanceof Error ? reason.message : String(reason);
    try { process.stderr.write(`storybloq: unhandled rejection: ${msg}\n`); } catch { /* stderr may also be closed */ }
    try { stopInboxWatcher(); } catch { /* best effort */ }
    process.exit(1);
  });

  // ISS-563: Silence stderr errors to prevent cascading crashes if the parent
  // closes stderr. process.stderr emits 'error' events that would otherwise
  // propagate as uncaught exceptions.
  process.stderr.on("error", () => { /* intentionally ignored */ });

  // ISS-563: Clean exit when Claude Code closes the stdio pipe.
  // Without this, the process zombies (kept alive by inbox watcher setInterval / FSWatcher)
  // and the next stdout.write() crashes with EPIPE.
  process.stdin.on("end", () => {
    try { process.stderr.write("storybloq: stdin closed, shutting down\n"); } catch { /* stderr may also be closed */ }
    try { stopInboxWatcher(); } catch { /* best effort */ }
    process.exit(0);
  });

  // ISS-563: Handle stdout errors gracefully.
  // When Claude Code closes its stdin (our stdout pipe), Node emits an 'error'
  // event on process.stdout. Without a handler, this becomes an uncaught exception.
  // Once stdout has errored the transport is unusable, so we always shut down.
  process.stdout.on("error", (err) => {
    const isEpipe = (err as NodeJS.ErrnoException).code === "EPIPE";
    try {
      process.stderr.write(
        isEpipe
          ? "storybloq: stdout pipe broken (EPIPE), shutting down\n"
          : `storybloq: stdout error: ${err.message}\n`,
      );
    } catch { /* stderr may also be closed */ }
    try { stopInboxWatcher(); } catch { /* best effort */ }
    process.exit(isEpipe ? 0 : 1);
  });

  // T-450: register as a live server so a death marker left by a PREDECESSOR
  // can be recognized as an ordinary restart rather than the client going away.
  // The successor never touches the predecessor's sessions, so this registry is
  // the only place that relationship is observable. Success here is also what
  // licenses this process to stamp its pid on sessions at all.
  bindServerRegistry(root);

  // Imported dynamically, not at module scope: the SDK's stdio.js imports
  // node:process, and Node's ESM builtin facade eagerly reads every export at
  // link time -- including the stdin getter, which constructs the TTY. Because
  // tsup bundles with splitting: false, a static import here gets hoisted to a
  // top-level import in dist/cli.js, defeating cli/index.ts's lazy --mcp guard
  // and making EVERY CLI invocation acquire stdin before argv parsing. On a
  // wedged pty that open() hangs uninterruptibly (ISS-1043). The dynamic form
  // survives bundling because esbuild preserves dynamic imports of externals.
  const { StdioServerTransport } = await import(
    "@modelcontextprotocol/sdk/server/stdio.js"
  );
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err: unknown) => {
  process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
