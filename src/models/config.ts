import { z } from "zod";

export const FeaturesSchema = z
  .object({
    tickets: z.boolean(),
    issues: z.boolean(),
    handovers: z.boolean(),
    roadmap: z.boolean(),
    reviews: z.boolean(),
    bus: z.boolean().optional(),
  })
  .passthrough();

export type Features = z.infer<typeof FeaturesSchema>;

// 1.8.0: passthrough (was strict) so future additive bus.* settings never brick
// older readers project-wide (ISS-858 pattern). No new tracked-config keys here.
export const BusConfigSchema = z.object({
  maxBodyBytes: z.number().int().min(1024).max(65536).optional(),
  maxHops: z.number().int().min(2).max(32).optional(),
  requireIssueForCritical: z.boolean().optional(),
  // T-430: per-project opt-in. When true, every new session auto-attaches to the
  // Bus with live delivery via the SessionStart hook (no per-session `bus setup`).
  autoAttach: z.boolean().optional(),
}).passthrough();

export type BusConfig = z.infer<typeof BusConfigSchema>;

/**
 * ISS-1012: per-project control of the turn-end status writer (feature-scoped,
 * at ConfigSchema ROOT, deliberately not under recipeOverrides -- that object is
 * a plain z.object whose undeclared keys are STRIPPED by parse, and this is not
 * a recipe dial). Passthrough so future additive statusWriter.* settings never
 * brick older readers (the bus/ISS-858 pattern).
 *
 * `stopHook: false` stops the Stop hook from doing ANY status work -- no session
 * scan, no payload build (which itself reaps stale subprocess records), no
 * gitignore self-heal, no write -- for nodes whose test harness treats any tree
 * write during a battery as a failure. The guide keeps writing on its own MCP
 * transitions, so the Mac app still gets a payload; a full kill would break the
 * app's telemetry watcher, health dot and the iOS transcript, all of which
 * bootstrap the session id from this file with no `.story/sessions/` fallback.
 */
export const StatusWriterConfigSchema = z.object({
  enabled: z.boolean().optional(),   // reserved; the writer has no global kill today
  stopHook: z.boolean().optional(),  // default true
  // ISS-1022: `presence: false` stops the presence hooks writing
  // `.story/telemetry/presence/` records for this project, and makes the Mac
  // app suppress any that already exist so nothing is left animating. Default
  // true; the producer fails OPEN to enabled on every uncertainty.
  presence: z.boolean().optional(),  // default true
}).passthrough();

export type StatusWriterConfig = z.infer<typeof StatusWriterConfigSchema>;

/**
 * T-499: session intel (token pressure, compaction forecast). Numbers with
 * bounds and never enums, for the reviewEffort reason: this schema is parsed,
 * not safe-parsed, and a typo must cost the project today's intel rather
 * than every command. Cross-field rules (imperative above advisory, floor at
 * or below cap) are NOT expressed here because a violated pair must fall back
 * per pair, not throw; `core/session-intel/config.ts` applies them and reports
 * the fallback. Passthrough so future additive keys never brick older readers.
 */
export const SessionIntelConfigSchema = z.object({
  enabled: z.boolean().optional(),                                   // default true
  advisoryPct: z.number().min(0.5).max(0.95).optional(),             // default 0.70
  imperativePct: z.number().min(0.6).max(0.99).optional(),           // default 0.90; must exceed advisoryPct
  imperativeHeadroomTokens: z.number().int().min(10_000).max(500_000).optional(), // default 50000 (T-533, r-awey8xrtwqf1r005)
  ceilingFraction: z.number().min(0.8).max(1).optional(),            // default 0.925 (measured, T-499)
  boundarySampleCount: z.number().int().min(1).max(50).optional(),   // default 20; also per-session ledger retention
  jumpAllowanceFloorTokens: z.number().int().min(0).max(10_000_000).optional(), // default 25000
  jumpAllowanceCapTokens: z.number().int().min(0).max(10_000_000).optional(),   // default 150000; must be >= floor
  maxSampleAgeMs: z.number().int().min(0).max(600_000).optional(),   // default 30000
  compactPendingTtlMs: z.number().int().min(10_000).max(3_600_000).optional(), // default 300000
  stepPct: z.number().min(0.01).max(0.5).optional(),                 // default 0.05
  // ISS-1197: the three handover re-arm gates. Suppression holds while ANY
  // of them is closed, so a handover is not demanded again on the next prompt.
  handoverRearmStepCapTokens: z.number().int().min(1_000).max(1_000_000).optional(), // default 25000
  handoverRearmIntervalMs: z.number().int().min(0).max(3_600_000).optional(),        // default 600000
  handoverRearmPrompts: z.number().int().min(0).max(50).optional(),                  // default 3
  // ISS-1197 commit 2: the compact-needed line. Must exceed imperativePct;
  // that pair rule lives in the reader, not here, like the other two.
  compactNeededPct: z.number().min(0.85).max(1).optional(),                          // default 0.98
  // T-501: 0 disables the usage-cost advisory; any other value is a
  // threshold compared as written. The union mirrors the hot-path reader's
  // `allowZero` rule exactly (the agreement test pins both ends).
  recommendedWindowMax: z.union([z.literal(0), z.number().int().min(100_000).max(1_000_000)]).optional(), // default 450000
  banner: z.boolean().optional(),                                    // default true
  promptHook: z.boolean().optional(),                                // default true
  guideDirective: z.boolean().optional(),                            // default true
}).passthrough();

export type SessionIntelConfigInput = z.infer<typeof SessionIntelConfigSchema>;

/**
 * T-502: `storybloq health`'s per-project switches. Booleans only, all
 * optional, all defaulting to true, `.passthrough()` so a future sixth check
 * added to a newer CLI's config never bricks an older reader (the
 * statusWriter/sessionIntel precedent).
 *
 * No toggle is declared as a boolean, so a bad VALUE can never reject the
 * config. This matters because `ConfigSchema` is PARSED, not safe-parsed, by
 * the project loader: a rejection here would turn `"cliVersion": "false"` into
 * a failure of every ordinary command, when the honest cost of that typo is
 * one health check running by default. Same division of labour as
 * `SessionIntelConfigSchema` and its hot-path reader: the schema is
 * permissive and the reader applies the per-value fallback.
 */
/**
 * Declared as `unknown`, not `boolean`, on purpose. The toggles must fall back
 * per key instead of rejecting, and the two Zod ways of saying that are both
 * worse here: `.catch()` makes a schema's input and output types diverge,
 * which breaks `ConfigSchema`'s use as a `ZodType<Out, Def, Out>` in
 * project-loader, and a plain `z.boolean()` would throw. The meaning of each
 * value lives in `core/health/config.ts`'s resolver, which is the single
 * place that turns anything-but-false into the documented default.
 */
const healthToggle = () => z.unknown().optional();

export const HealthCheckConfigSchema = z.object({
  enabled: healthToggle(),               // boolean, default true
  checks: z.object({
    usageWindow: healthToggle(),         // boolean, default true
    cliVersion: healthToggle(),          // boolean, default true
    codexBridge: healthToggle(),         // boolean, default true
    skillVersion: healthToggle(),        // boolean, default true
    crossSessionInbound: healthToggle(), // boolean, default true
  }).passthrough().optional(),
}).passthrough();

export type HealthCheckConfigInput = z.infer<typeof HealthCheckConfigSchema>;

/**
 * C-v4.1 commit 4, plan 4.2 and 4.3: git facts settings. Every key is
 * optional; an invalid value is refused at load with its path, and a default
 * is never applied in its place. 0 for maxGraphCommits means "do not scan".
 * The two patterns are user input matched on a read path: at most 200
 * characters and they must compile (snapshot.ts matches only bounded strings).
 */
function compilesBounded(v: string): boolean {
  if (v.length > 200) return false;
  try {
    new RegExp(v);
    return true;
  } catch {
    return false;
  }
}
const BoundedPatternSchema = z.string().min(1).refine(compilesBounded, { message: "must be a regular expression of at most 200 characters that compiles" });

export const GitStateConfigSchema = z.object({
  maxGraphCommits: z.number().int().nonnegative().optional(),       // default 200000; 0 = scan disabled
  maxRefs: z.number().int().positive().optional(),                  // default 10000
  subjectPattern: BoundedPatternSchema.optional(),                  // default: the landings matcher
  releaseTagPattern: BoundedPatternSchema.optional(),               // default ^v?\d+\.\d+\.\d+
  defaultBranch: z.string().min(1).regex(/^[^\s~^:?*\[\\]+$/, "must be a branch name").optional(), // default: origin/HEAD, then init.defaultBranch
  // requireCommitOnComplete (C-v4.1 commit 6, ISS-1433 (4)) is read raw by core/completion-check.ts: only `true` turns it on.
}).passthrough();

export type GitStateConfig = z.infer<typeof GitStateConfigSchema>;

// C-v4.1 5.4 (pen ruling Q4): the only way an item is non-code is an explicit
// entry here, by canonical ref, with a reason of at most 200 bytes. Written
// only by `storybloq proof non-code add|remove`.
export const ProofConfigSchema = z.object({
  nonCodeItems: z.array(z.object({
    ref: z.string().min(1),
    reason: z.string().min(1).refine((s) => Buffer.byteLength(s, "utf8") <= 200, { message: "at most 200 bytes" }),
  }).strict()).optional(),
}).passthrough();

export const ConfigSchema = z
  .object({
    version: z.number().int().min(1),
    schemaVersion: z.number().int().optional(),
    project: z.string().min(1),
    // C-v4.1 2.1: the board's durable id, `b-` plus 16 Crockford characters.
    // Declared permissively (any string) so a hand-edited value never blocks
    // the config load; src/core/board-id.ts treats a malformed value as absent.
    boardId: z.string().optional(),
    type: z.string(),
    language: z.string(),
    features: FeaturesSchema,
    bus: BusConfigSchema.optional(),
    statusWriter: StatusWriterConfigSchema.optional(),
    sessionIntel: SessionIntelConfigSchema.optional(),
    healthCheck: HealthCheckConfigSchema.optional(),
    gitState: GitStateConfigSchema.optional(),
    proof: ProofConfigSchema.optional(),
    // C-v4.1 commit 6: receipts.landingPolicy is read raw by core/landing-ready.ts; an invalid value falls back with a note, never a throw.
    receipts: z.object({}).passthrough().optional(),
    recipe: z.string().optional(),  // default "coding" applied in guide.ts handleStart
    // ISS-730: opt-in continuous cross-reference integrity check. When true,
    // loadProject runs a full validateProject pass and surfaces ERROR-level
    // findings as advisory "cross_reference" load warnings (never fatal, never
    // trips strict mode). Off by default to keep loads O(per-file) and to avoid
    // bricking reads on a pre-existing dangling reference.
    validateOnLoad: z.boolean().optional(),
    recipeOverrides: z.object({
      maxTicketsPerSession: z.number().min(0).optional(),
      compactThreshold: z.string().optional(),
      reviewBackends: z.array(z.string()).optional(),
      codexReviewBackends: z.array(z.string()).optional(),
      handoverInterval: z.number().min(0).optional(),
      stages: z.record(z.record(z.unknown())).optional(),
      // T-328: accepted-input set, not the canonical set. The legacy "none" is
      // still valid in any config written before this ticket; it normalizes to
      // "current" when the recipe is resolved.
      branchStrategy: z.enum(["current", "per-ticket", "main", "none"]).optional(),
      // ISS-1509 B2: "advise" (default) or "refuse". Declared so every parsed
      // config write keeps it; unknown so a bad value never fails the load.
      // Read only through duplicatePolicyOf (src/core/duplicate-policy.ts).
      duplicatePolicy: z.unknown().optional(),
      maxParallelAgents: z.number().min(1).max(8).optional(),
      // T-461: the review-effort dial. Declared here because this object is a
      // plain z.object -- an undeclared key is STRIPPED by parse, which is what
      // silently killed the project-default precedence level until an
      // end-to-end start test caught it.
      //
      // Deliberately NOT an enum, unlike branchStrategy above. project-loader
      // calls ConfigSchema.parse (not safeParse), so an enum would turn a typo
      // in this one field into a THROW that breaks every command that loads the
      // project. The dial's own normalizer fails an unreadable value closed to
      // standard, which costs the project today's review instead of its config.
      reviewEffort: z.unknown().optional(),
      // T-461: `lenses` and `maxLenses` are read by the lens harness. Declared
      // here for the same reason as reviewEffort -- an undeclared key is
      // STRIPPED by parse -- and permissive for the same reason too: this
      // schema is parsed, not safe-parsed, so a strict shape would turn a typo
      // into a throw that breaks every command. The harness validates and
      // falls back per field.
      lensConfig: z.unknown().optional(),
      // T-475: threshold for `validate`'s stale_earmark check
      // (isTicketEarmarkStale/isIssueEarmarkStale) -- how long an earmark may
      // sit unconverted (reserved) or unclaimed (assigned, no matching
      // ticket claim; always for issues per AM-b) before it is flagged.
      earmarkStaleThresholdHours: z.number().min(0).optional(),
      // T-481: aging thresholds (src/core/aging.ts, AGING_DEFAULTS). Read by
      // agingConfig; no consumer ranks or flags on them yet.
      staleInProgressDays: z.number().min(0).optional(),
      staleCriticalIssueDays: z.number().min(0).optional(),
      agingIssueDays: z.number().min(0).optional(),
      agingIssueBoostPerMonth: z.number().min(0).optional(),
      agingStaleInProgressPenalty: z.number().min(0).optional(),
      // ISS-1282: `{ geminiRuling: "r-..." }`, the owner ruling under which a
      // Gemini-observed bridge review may satisfy a gate. Permissive for the
      // reviewEffort reason; the review stages read and validate it.
      reviewGate: z.unknown().optional(),
    }).optional(),
    nodes: z.record(z.string(), z.unknown()).optional(),
    orchestrator: z.string().optional(),
    federation: z.record(z.unknown()).optional(),
    team: z.object({
      enabled: z.boolean().optional(),
      minCliVersion: z.string().optional(),
      minMacVersion: z.string().optional(),
      requiredFeatures: z.array(z.string()).optional(),
      claimStalenessHours: z.number().finite().nonnegative().optional(),
      idAllocator: z.enum(["local", "git-refs"]).optional(),
      idAllocatorRemote: z.string().regex(/^[A-Za-z0-9._-]+$/).refine((v) => !v.startsWith("-"), "Remote name must not start with -").optional(),
      protectedRef: z.string().min(1).refine((v) => !v.startsWith("-"), "Protected ref must not start with -").optional(),
      mergeDriverVersion: z.number().int().optional(),
    }).optional(),
    // T-537: how far `checkpoint enable` got, so an interrupted enable is
    // finished by running it again. Declared, like contractMeasurement below,
    // so a future tightening cannot drop it.
    checkpointEnable: z.object({
      step: z.enum(["attributes", "complete"]),
      at: z.string(),
    }).passthrough().optional(),
    // T-495: the review-contract measurement window, written once by
    // `review-stats --open-window` and closed once by `--close-window`.
    //
    // DECLARED rather than left to `.passthrough()`. Passthrough would carry it
    // today, but the guarantee this key needs is that a future tightening of
    // the top-level object cannot silently drop it: a window that parses away
    // is a window that does not exist, and the reader would then report
    // UNDETERMINED for a week that really was measured.
    //
    // Deliberately at the TOP LEVEL and not under `recipeOverrides`, which is a
    // plain z.object that strips what it does not declare. It is also not a
    // recipe knob: it is a record of a measurement, not a setting.
    // T-572: the journey-only fence (journey writes on a team board need this
    // at least the release that ships journeys). TOP LEVEL, not under `team`:
    // 1.16.0 strips undeclared `team` keys on every config write but keeps
    // unknown top-level keys. Loose on purpose: a malformed value never breaks
    // the config load; the journey write guard validates it and fails closed.
    journeyMinCliVersion: z.unknown().optional(),
    // T-577 C: the status advisory's two top-level keys (top level for the
    // same 1.16.0 reason as journeyMinCliVersion). Loose: a malformed value
    // never breaks the config load; the advisory reads a non-empty string hint
    // and an exact `false`, and stays silent on anything else.
    federationHint: z.unknown().optional(),
    federationAdvisory: z.unknown().optional(),
    contractMeasurement: z.object({
      openedAt: z.string(),
      closedAt: z.string().nullable(),
      baselineHash: z.string(),
      roots: z.array(z.string()),
      // T-495 reader: what the three divergence checks saw at close. Written in
      // the same atomic replace as `closedAt`, because a closed window without
      // them cannot support the VOID decision and `readContractWindow` refuses
      // that combination. Nullable per field: an observation that could not be
      // made must not read as a clean one.
      closeObservations: z.object({
        reReadHash: z.string().nullable(),
        // A COUNT, so a nonnegative integer. `-1` is not an unreadable
        // observation, it is a number that answers the verdict's "above zero"
        // question wrongly, and unreadable must be `null`.
        commitsTouchingReview: z.number().int().nonnegative().nullable(),
        reviewDirty: z.boolean().nullable(),
        notes: z.array(z.string()),
      }).nullable().optional(),
    }).optional(),
  })
  .passthrough();

export type Config = z.infer<typeof ConfigSchema>;
