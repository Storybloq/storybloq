#!/usr/bin/env node

import type { FailUsageYargs, FailUsageOptionsSource } from "./fail-usage.js";
import { entryDeprecationLine, resolveEntryMode } from "./entry-mode.js";

export {};

// --mcp flag: start MCP server instead of CLI.
// Enables one-line registration: claude mcp add storybloq -- npx -y @storybloq/storybloq --mcp
// ISS-1278: the mode is resolved once, from the first argument (see entry-mode.ts).
const entryMode = process.argv[2] === "--local-cli" ? undefined : resolveEntryMode(process.argv.slice(2));
const entryDeprecation = entryMode === undefined ? null : entryDeprecationLine(entryMode);
if (entryMode === undefined) {
  try {
    const { runLocalProjectCommand } = await import("./local-profile.js");
    await runLocalProjectCommand(process.argv.slice(3), process.cwd(), async (root, args) => {
      process.chdir(root);
      process.env.STORYBLOQ_PROJECT_ROOT = root;
      delete process.env.CLAUDESTORY_PROJECT_ROOT;
      delete process.env.STORYBLOQ_APPROVED_NODE_ROOTS;
      process.argv = [...process.argv.slice(0, 2), ...args];
      await runCli(true);
    });
  } catch (error) {
    process.stderr.write(`Storybloq local command: ${(error as Error).message}\n`);
    process.exitCode = 2;
  }
} else if (entryMode.kind === "board") {
  if (entryDeprecation) process.stderr.write(entryDeprecation);
  // Keep the board SDK out of ordinary CLI startup and preserve the task cwd.
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const board = spawn(process.execPath, [fileURLToPath(new URL("./board/server.js", import.meta.url)), "--local", "--local-cli-profile-v1"], {
    stdio: "inherit",
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => board.kill(signal));
  }
  board.on("error", () => {
    process.stderr.write("Storybloq board could not start. Reinstall Storybloq and retry.\n");
    process.exitCode = 1;
  });
  board.on("exit", (code) => { process.exitCode = code ?? 1; });
} else if (entryMode.kind === "cli") {
  await runCli();
} else {
  if (entryDeprecation) process.stderr.write(entryDeprecation);
  await import("../mcp/index.js");
}

// preCommandHousekeeping lives in ./housekeeping.ts so its behavior can be
// exercised by tests without triggering the top-level `runCli()` execution
// in this module.

/**
 * ISS-570 G1: one-line stderr banner when a newer @storybloq/storybloq
 * is available. Reads cache only; never blocks exit on network. The
 * background refresh from preCommandHousekeeping primes the cache for
 * the next invocation.
 */
async function emitUpdateBannerIfStale(version: string): Promise<void> {
  if (!version || version === "0.0.0-dev") return;
  try {
    const { readUpdateCacheSync, formatUpdateBanner } = await import("../core/update-check.js");
    const banner = formatUpdateBanner(readUpdateCacheSync(version));
    if (banner) process.stderr.write(banner);
  } catch {
    // Best-effort.
  }
}

async function runCli(taskLocal = false): Promise<void> {
  const { default: yargs } = await import("yargs");
  const { hideBin } = await import("yargs/helpers");
  const { ExitCode, formatError, errorEnvelope } = await import("../core/output-formatter.js");
  const { writeOutput, configureCliNotifications } = await import("./run.js");
  configureCliNotifications(!taskLocal);
  const { configureRawMode, checkRawMode, rawRejectionPending, RAW_REJECTION_EXIT } = await import("./raw-mode.js");
  const { takeArrayOptionError, resetArrayOptionError } = await import("./array-options.js");
  const { buildUsageInfo, truncateHelpText, FAIL_USAGE_HELP_BYTE_BUDGET } = await import("./fail-usage.js");
  const {
    registerInitCommand,
    registerBusCommand,
    registerStatusCommand,
    registerWaitingCommand,
    registerPhaseCommand,
    registerTicketCommand,
    registerIssueCommand,
    registerHandoverCommand,
    registerBlockerCommand,
    registerValidateCommand,
    registerSnapshotCommand,
    registerRecapCommand,
    registerWatchCommand,
    registerReviewStatsCommand,
    registerExportCommand,
    registerNoteCommand,
    registerArrangementCommand,
    registerDuetCommand,
    registerRulingCommand,
    registerCapabilityCommand,
    registerTermCommand,
    registerProjectionCommand,
    registerBriefCommand,
    registerLedgerCommand,
    registerGateAckCommand,
    registerCheckpointCommand,
    registerLandingsCommand,
    registerLandCommand,
    registerEarmarkCommand,
    registerLessonCommand,
    registerRecommendCommand,
    registerDispatchCommand,
    registerReferenceCommand,
    registerSelftestCommand,
    registerHealthCommand,
    registerCodexReviewCommand,
    registerSetupReviewCommand,
    registerSetupApplyCommand,
    registerSetupReportCommand,
    registerSetupVerifyCommand,
    registerSetupCommand,
    registerUpdateCommand,
    registerSetupSkillCommand,
    registerHookStatusCommand,
    registerHookBusToolCommand,
    registerConfigCommand,
    registerSessionCommand,
    registerRosterCommand,
    registerDeviceCommand,
    registerRepairCommand,
    registerReconcileCommand,
    registerTriageCommand,
    registerConflictsCommand,
    registerResolveCommand,
    registerBoardIdCommand,
    registerReceiptCommand,
    registerProofCommand,
    registerGcCommand,
    registerMergeDriverCommand,
    registerTeamCommand,
    registerMigrateCommand,
    registerNodeCommand,
    registerFeedbackCommand,
    registerStateCommand,
    registerJourneyCommand,
  } = await import("./register.js");

  // Version injected at build time by tsup define
  const version = process.env.STORYBLOQ_VERSION ?? "0.0.0-dev";

  // ISS-736 / ISS-777: some entry points run programmatically many times and
  // must not do per-invocation housekeeping (awaited skill refresh + a
  // background npm-registry fetch): the git merge driver (spawned once per
  // merged .story file) and the Claude Code hooks (hook-status Stop hook,
  // session compact-prepare/resume-prompt). shouldSkipHousekeeping is the pure
  // predicate covering them; interactive commands keep housekeeping.
  const dispatchedArgv = hideBin(process.argv);
  const dispatchedCommand = dispatchedArgv[0];
  const { shouldSkipHousekeeping } = await import("./housekeeping.js");

  // ISS-570: silent skill-dir refresh if the CLI version changed + schedule
  // a background update check so the next invocation's banner is fresh.
  if (!taskLocal && !shouldSkipHousekeeping(dispatchedArgv)) {
    const { preCommandHousekeeping } = await import("./housekeeping.js");
    await preCommandHousekeeping(version, dispatchedArgv);
  }

  class HandledError extends Error {
    constructor() {
      super("HANDLED_ERROR");
      this.name = "HandledError";
    }
  }

  const rawArgs = hideBin(process.argv);
  function sniffFormat(args: string[]): "json" | "md" {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "--format" && args[i + 1] === "json") return "json";
      if (args[i]?.startsWith("--format=") && args[i]!.slice("--format=".length) === "json") return "json";
    }
    return "md";
  }
  const errorFormat = sniffFormat(rawArgs);

  let cli = yargs(rawArgs)
    .scriptName("storybloq")
    // ISS-1492: --version exits here, after preCommandHousekeeping has run but before its unref'd
    // background registry fetch can land, so --version never refreshes the update-check cache. That is
    // deliberate: --version stays instant and never waits on the network; any other command refreshes.
    .version(version)
    .strict()
    .demandCommand(1, "Specify a command. Run with --help for available commands.")
    .help()
    .fail((msg, err, y) => {
      // Array-option policies run in yargs coerce callbacks. yargs wraps whatever
      // they throw in its own YError, discarding the class and its code, so an
      // `err instanceof CliValidationError` test here would never match and the
      // rethrow below would report user input as io_error. takeArrayOptionError
      // recovers the original by message. Scoped to array options only: every
      // other error class, including plain Errors from .check(), keeps its path.
      const arrayOptionError = err ? takeArrayOptionError(msg ?? "") : null;
      if (arrayOptionError) {
        writeOutput(formatError(arrayOptionError.code, arrayOptionError.message, errorFormat), errorFormat);
        process.exitCode = ExitCode.USER_ERROR;
        throw new HandledError();
      }
      if (err) throw err;

      // ISS-1189: @types/yargs declares this third parameter as the full
      // Argv<T>, but the object yargs actually hands .fail() at runtime is a
      // restricted subset -- verified against the installed yargs@17 to have
      // no getOptions() at all, and a .help() that returns a plain string
      // synchronously despite being typed to return Argv<T>. FailUsageYargs
      // is that verified runtime shape; the cast below is deliberate, not a
      // type-safety hole this code introduces.
      const failUsage = y as unknown as FailUsageYargs;
      // ISS-1189 Codex round 1: parseEntries's "[required]" tag detection is
      // read straight off .help()'s rendered text, so it inherits whatever
      // yargs decided to render it in. Two real environment conditions were
      // found to break that: (1) yargs auto-selects its locale from
      // LC_ALL/LANG/LANGUAGE, so under e.g. LANG=fr_FR the tag renders as
      // "[requis]", not "[required]"; (2) a narrow wrap width (auto-detected
      // from a real terminal's COLUMNS, or an explicit .wrap() call) can
      // split the tag itself across lines ("[required" / "]"). Both are
      // fixed at the source -- forcing English + unbounded wrap on `cli`
      // right before generating the help text used for BOTH parsing and the
      // text-mode appendix -- rather than trying to make the parser
      // tolerant of every locale's translated tag or every wrap width's
      // split points. `--help` itself never reaches this branch (a separate
      // parse that exits before .fail()), so this cannot change --help's own
      // output; it only fixes the failure-usage appendix ISS-1189 adds.
      cli.locale("en");
      cli.wrap(null);
      const helpText = failUsage.help();
      // getOptions() is absent from @types/yargs entirely; cli (the outer,
      // fully-registered instance by the time this callback runs) is where
      // it is verified to reliably return choices, unlike y's demandedOptions.
      const usage = buildUsageInfo(helpText, failUsage.getDescriptions(), cli as unknown as FailUsageOptionsSource);
      if (errorFormat === "json") {
        const envelope = errorEnvelope("invalid_input", msg ?? "Unknown error");
        writeOutput(JSON.stringify({ ...envelope, error: { ...envelope.error, usage } }, null, 2), "json");
      } else {
        const { text } = truncateHelpText(helpText, FAIL_USAGE_HELP_BYTE_BUDGET);
        writeOutput([formatError("invalid_input", msg ?? "Unknown error", errorFormat), "", text].join("\n"), errorFormat);
      }
      process.exitCode = ExitCode.USER_ERROR;
      throw new HandledError();
    })
    // ISS-910: --raw is only meaningful for the JSON envelope, and raw mode is
    // armed here, before any handler runs. Commands that never registered
    // --raw parse it as undefined (and strict mode rejects it outright), so
    // this is inert for them.
    //
    // The misuse is reported HERE rather than through .check() or a rethrow:
    // a .check() failure reaches .fail() with a truthy err, which the shared
    // handler rethrows into the io_error catch-all -- the wrong code for user
    // input. Printing here and throwing HandledError gives the correct
    // invalid_input envelope exactly once, because handleUnexpectedError
    // early-returns on HandledError. Adding a branch to .fail() instead would
    // perturb the pinned handling of a CliValidationError raised inside an
    // async handler, which double-printed when tried (ISS-886 boundary tests).
    .middleware((argv) => {
      const problem = checkRawMode(argv as { raw?: unknown; format?: unknown });
      if (problem !== true) {
        writeOutput(formatError("invalid_input", problem, errorFormat), errorFormat);
        process.exitCode = ExitCode.USER_ERROR;
        throw new HandledError();
      }
      configureRawMode((argv as { raw?: unknown }).raw, (argv as { format?: unknown }).format);
    });

  cli = registerInitCommand(cli);
  cli = registerBusCommand(cli);
  cli = registerStatusCommand(cli);
  cli = registerWaitingCommand(cli);
  cli = registerPhaseCommand(cli);
  cli = registerTicketCommand(cli);
  cli = registerIssueCommand(cli);
  cli = registerNoteCommand(cli);
  cli = registerArrangementCommand(cli);
  cli = registerDuetCommand(cli);
  cli = registerRulingCommand(cli);
  cli = registerCapabilityCommand(cli);
  cli = registerTermCommand(cli);
  cli = registerProjectionCommand(cli);
  cli = registerBriefCommand(cli);
  cli = registerLedgerCommand(cli);
  cli = registerGateAckCommand(cli);
  cli = registerCheckpointCommand(cli);
  cli = registerLandingsCommand(cli);
  cli = registerLandCommand(cli);
  cli = registerEarmarkCommand(cli);
  cli = registerLessonCommand(cli);
  cli = registerHandoverCommand(cli);
  cli = registerBlockerCommand(cli);
  cli = registerValidateCommand(cli);
  cli = registerRepairCommand(cli);
  cli = registerReconcileCommand(cli);
  cli = registerTriageCommand(cli);
  cli = registerConflictsCommand(cli);
  cli = registerResolveCommand(cli);
  cli = registerBoardIdCommand(cli);
  cli = registerReceiptCommand(cli);
  cli = registerProofCommand(cli);
  cli = registerGcCommand(cli);
  cli = registerMergeDriverCommand(cli);
  cli = registerTeamCommand(cli);
  cli = registerMigrateCommand(cli);
  cli = registerSnapshotCommand(cli);
  cli = registerRecapCommand(cli);
  cli = registerWatchCommand(cli);
  cli = registerReviewStatsCommand(cli);
  cli = registerExportCommand(cli);
  cli = registerRecommendCommand(cli);
  cli = registerDispatchCommand(cli);
  cli = registerReferenceCommand(cli);
  cli = registerSelftestCommand(cli);
  cli = registerHealthCommand(cli);
  cli = registerCodexReviewCommand(cli);
  cli = registerSetupReviewCommand(cli);
  cli = registerSetupApplyCommand(cli);
  cli = registerSetupReportCommand(cli);
  cli = registerSetupVerifyCommand(cli);
  cli = registerSetupCommand(cli);
  cli = registerUpdateCommand(cli);
  cli = registerSetupSkillCommand(cli);
  cli = registerHookStatusCommand(cli);
  cli = registerHookBusToolCommand(cli);
  cli = registerConfigCommand(cli);
  cli = registerNodeCommand(cli);
  cli = registerSessionCommand(cli);
  cli = registerRosterCommand(cli);
  cli = registerDeviceCommand(cli);
  cli = registerFeedbackCommand(cli);
  cli = registerStateCommand(cli);
  cli = registerJourneyCommand(cli);

  function handleUnexpectedError(err: unknown): void {
    if (err instanceof HandledError) return;
    const message = err instanceof Error ? err.message : String(err);
    writeOutput(formatError("io_error", message, errorFormat), errorFormat);
    process.exitCode = ExitCode.USER_ERROR;
  }

  try {
    // Bound the array-option error slot to this parse: clear before so no stale
    // entry can be matched, and after so nothing outlives the parse that set it.
    resetArrayOptionError();
    await cli.parseAsync().catch(handleUnexpectedError);
  } catch (err: unknown) {
    handleUnexpectedError(err);
  } finally {
    resetArrayOptionError();
  }

  // ISS-910: a raw-mode rejection must survive the command runner's own exit
  // code assignment, which happens after writeOutput; escalate here, once,
  // after the whole parse.
  if (rawRejectionPending()) {
    process.exitCode = RAW_REJECTION_EXIT;
  }

  // ISS-570 G1: banner is the last thing the CLI does, after the command's
  // own output. Prints to stderr so it never interferes with structured
  // JSON on stdout. ISS-736: gated on TTY/env/command via the pure guard.
  const { shouldEmitUpdateBanner } = await import("../core/update-check.js");
  if (!taskLocal && shouldEmitUpdateBanner({ stderrIsTTY: process.stderr.isTTY === true, env: process.env, command: dispatchedCommand })) {
    await emitUpdateBannerIfStale(version);
  }
}
