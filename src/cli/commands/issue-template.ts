/**
 * ISS-1431 (plan A, commit 4): the filing template. Guidance, not a schema:
 * nothing validates the free text against it.
 */

/** The five-part shape, one line, for the issue_create MCP description. */
export const ISSUE_FILING_SHAPE = "Impact shape: finding first; file:line; the sha it was read at; verified against main; one fix sentence.";

/** The scaffold `storybloq issue create --template` prints. */
export const ISSUE_TEMPLATE = [
  "Finding: <what is wrong, stated first, as observed>",
  "Location: <file:line>",
  "Read at: <the commit sha the code was read at>",
  "Verified against main: <yes, how; or no, why not>",
  "Fix: <one sentence>",
].join("\n");

/** Create options that `--template` refuses (it takes none of them). */
export const TEMPLATE_EXCLUSIVE = [
  "title", "severity", "impact", "description", "stdin", "phase", "priority", "waiting-on", "dedupe-key", "created-by",
  "components", "related-tickets", "location", "source-ref", "cites-ruling", "commit",
] as const;

/**
 * Stands in for --title and --severity under --template, so yargs's own
 * demandOption stays in force for every ordinary create (its invalid_input
 * error and usage appendix are unchanged). Never written anywhere.
 */
export const TEMPLATE_FILL = "\u0000template";

/** Before-validation middleware: fills the demanded options under --template. */
export function templatePrefill(argv: Record<string, unknown>): void {
  if (argv.template !== true) return;
  for (const k of ["title", "severity"]) if (argv[k] === undefined) argv[k] = TEMPLATE_FILL;
}

/**
 * The create command's argument check: --template stands alone; otherwise
 * impact or stdin, as before (title and severity stay demanded by yargs).
 */
export function checkIssueCreateArgs(a: Readonly<Record<string, unknown>>): true {
  if (a.template === true) {
    const used = TEMPLATE_EXCLUSIVE.filter((k) => a[k] !== undefined && a[k] !== TEMPLATE_FILL);
    if (used.length > 0) throw new Error(`The --template option takes no other create option: ${used.map((k) => `--${k}`).join(", ")}`);
    return true;
  }
  // ISS-1482: the hidden --description alias counts as the impact text.
  if (!a.impact && !a.description && !a.stdin) throw new Error("Specify either --impact or --stdin");
  return true;
}
