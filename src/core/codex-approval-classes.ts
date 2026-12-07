/**
 * ISS-1489: every registered Storybloq MCP tool sits in exactly one Codex
 * approval class, by an explicit reviewed list, never a complement, so a new
 * tool fails test/core/codex-approval-classes.test.ts until it is classified
 * and is never pre-approved by accident.
 *
 * - Class 1 is `CODEX_READ_ONLY_APPROVAL_TOOLS` (setup-skill.ts), approved by
 *   every `storybloq setup --client codex`.
 * - Class R: reads that are not on the read-only list. Left prompted.
 * - Class 2: board and coordination writes that `--approve-writes` approves
 *   for a headless Codex.
 * - Class 3: never pre-approved by Storybloq, each with its reason: a tool
 *   that on its ordinary call runs a project-defined command, pushes work to
 *   a remote, or changes machine or client configuration.
 *
 * Class 2 RESIDUALS, each real but conditional, stated to the user by
 * `--approve-writes` (CODEX_WRITE_RESIDUALS) rather than hidden:
 * - R-a: any board write called with `commit: true` (board-write-tools.ts:171)
 *   reaches board-git-state.ts:469, a `git commit` with no --no-verify, so
 *   this repository's commit hooks run outside Codex's sandbox. Caller-triggered.
 * - R-b: in team mode with `idAllocator: "git-refs"`, ticket, issue, note and
 *   lesson creates (and review_lenses_synthesize, which files issues) reserve
 *   the display id through remote-refs.ts:45, whose `git push` (line 109) to
 *   the configured remote runs the pre-push hook.
 * - R-c: bus_send and bus_redeliver wake the recipient's Codex session
 *   (wake-runner.ts:263: `codex app-server daemon version`, then turn/start).
 * - R-d: review_lenses_prepare runs the detect-secrets binary found on PATH
 *   (secrets-gate.ts:56 and 106) over validated project files.
 * Neutralising R-a and R-b needs the server to know it is pre-approved; that
 * is a separate design, not done here.
 *
 * The hidden legacy names of the write families (HIDDEN_LEGACY_TOOLS) are
 * class 2 by family; Codex only discovers listed tools, so no table is ever
 * written for them.
 */

export const CODEX_UNLISTED_READ_TOOLS = [
  "storybloq_arrangement_get",
  "storybloq_capability_get",
  "storybloq_capability_list",
  "storybloq_capability_match",
  "storybloq_context_brief",
  "storybloq_earmark_get",
  "storybloq_gate_ack_get",
  "storybloq_health",
  "storybloq_review_lenses_judge",
  "storybloq_roster_get",
  "storybloq_ruling_current",
  "storybloq_ruling_get",
  "storybloq_ruling_list",
  "storybloq_session_intel",
  "storybloq_setup_report",
  "storybloq_term_get",
  "storybloq_term_list",
  "storybloq_term_match",
  "storybloq_watch",
] as const;

export const CODEX_APPROVABLE_WRITE_TOOLS = [
  "storybloq_arrangement_coordinate",
  "storybloq_arrangement_create",
  "storybloq_arrangement_rebind",
  "storybloq_arrangement_update",
  "storybloq_bus_ack",
  "storybloq_bus_redeliver",
  "storybloq_bus_send",
  "storybloq_bus_thread_update",
  "storybloq_capability_check",
  "storybloq_capability_write",
  "storybloq_checkpoint_evidence",
  "storybloq_checkpoint_write",
  "storybloq_device",
  "storybloq_earmark_write",
  "storybloq_gate_ack_contest",
  "storybloq_gate_ack_create",
  "storybloq_handover_create",
  "storybloq_issue_append",
  "storybloq_issue_create",
  "storybloq_issue_meta_set",
  "storybloq_issue_meta_unset",
  "storybloq_issue_update",
  "storybloq_lesson_create",
  "storybloq_lesson_reinforce",
  "storybloq_lesson_update",
  "storybloq_note_create",
  "storybloq_note_update",
  "storybloq_phase_create",
  "storybloq_projection_write",
  "storybloq_receipt_add",
  "storybloq_review_lenses_prepare",
  "storybloq_review_lenses_synthesize",
  "storybloq_ruling_write",
  "storybloq_session_milestone",
  "storybloq_snapshot",
  "storybloq_term_write",
  "storybloq_ticket_create",
  "storybloq_ticket_meta_set",
  "storybloq_ticket_meta_unset",
  "storybloq_ticket_update",
] as const;

/** Never pre-approved by Storybloq; the reason is part of the review. */
export const CODEX_NEVER_PREAPPROVED_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  storybloq_land: "pushes commits to a git remote",
  storybloq_setup_apply: "changes client and machine setup (skills, MCP registration, hooks)",
  storybloq_setup_verify: "runs an establishment ticket's arbitrary test command",
  storybloq_node_init: "writes .story/ into another repository",
  storybloq_node_add: "registers a node path, which may be outside the workspace",
  storybloq_node_update: "can replace a node's filesystem path, redirecting later node reads and writes",
  storybloq_register_subprocess: "registers a process with the monitors",
  storybloq_unregister_subprocess: "unregisters a process from the monitors",
  storybloq_selftest: "creates, updates and deletes entities",
  // ISS-1489 A1: the sidecar it starts is Storybloq's own, but start also runs
  // the project's configured test command through a shell (test baseline).
  storybloq_autonomous_guide: "start runs the project's configured test command in a shell and starts a background liveness process",
});

/**
 * ISS-1489 B1: which residual each class-2 tool can trigger. `commit`: the
 * tool accepts `commit: true` (R-a, commit hooks). `createsId`: the tool
 * allocates a display id, which on a git-refs team board pushes an id ref
 * (R-b). Every class-2 tool must have an entry; the every-tool test checks
 * `commit` against the registered schema.
 */
export const CODEX_WRITE_TOOL_TRAITS: Readonly<Record<string, { readonly commit: boolean; readonly createsId: boolean }>> = Object.freeze({
  storybloq_arrangement_coordinate: { commit: true, createsId: false },
  storybloq_arrangement_create: { commit: true, createsId: false },
  storybloq_arrangement_rebind: { commit: true, createsId: false },
  storybloq_arrangement_update: { commit: true, createsId: false },
  storybloq_bus_ack: { commit: false, createsId: false },
  storybloq_bus_redeliver: { commit: false, createsId: false },
  storybloq_bus_send: { commit: false, createsId: false },
  storybloq_bus_thread_update: { commit: false, createsId: false },
  storybloq_capability_check: { commit: false, createsId: false },
  storybloq_capability_write: { commit: true, createsId: false },
  storybloq_checkpoint_evidence: { commit: true, createsId: false },
  storybloq_checkpoint_write: { commit: true, createsId: false },
  storybloq_device: { commit: false, createsId: false },
  storybloq_earmark_write: { commit: true, createsId: false },
  storybloq_gate_ack_contest: { commit: true, createsId: false },
  storybloq_gate_ack_create: { commit: true, createsId: false },
  storybloq_handover_create: { commit: true, createsId: false },
  storybloq_issue_append: { commit: true, createsId: false },
  storybloq_issue_create: { commit: true, createsId: true },
  storybloq_issue_meta_set: { commit: true, createsId: false },
  storybloq_issue_meta_unset: { commit: true, createsId: false },
  storybloq_issue_update: { commit: true, createsId: false },
  storybloq_lesson_create: { commit: true, createsId: true },
  storybloq_lesson_reinforce: { commit: true, createsId: false },
  storybloq_lesson_update: { commit: true, createsId: false },
  storybloq_note_create: { commit: true, createsId: true },
  storybloq_note_update: { commit: true, createsId: false },
  storybloq_phase_create: { commit: true, createsId: false },
  storybloq_projection_write: { commit: true, createsId: false },
  storybloq_receipt_add: { commit: true, createsId: false },
  storybloq_review_lenses_prepare: { commit: false, createsId: false },
  storybloq_review_lenses_synthesize: { commit: false, createsId: true },
  storybloq_ruling_write: { commit: true, createsId: false },
  storybloq_session_milestone: { commit: false, createsId: false },
  storybloq_snapshot: { commit: true, createsId: false },
  storybloq_term_write: { commit: true, createsId: false },
  storybloq_ticket_create: { commit: true, createsId: true },
  storybloq_ticket_meta_set: { commit: true, createsId: false },
  storybloq_ticket_meta_unset: { commit: true, createsId: false },
  storybloq_ticket_update: { commit: true, createsId: false },
});

/** What `--approve-writes` pre-approves beyond Storybloq's own records (the residuals above), in plain words. */
export const CODEX_WRITE_RESIDUALS: readonly string[] = Object.freeze([
  "A write that asks to commit makes a git commit, which runs this repository's commit hooks outside Codex's sandbox.",
  "In team mode with git-refs ids, creating an item pushes an id ref to the configured remote, which runs its pre-push hook.",
  "Sending or redelivering a bus message can wake another Codex session.",
  "Lens review preparation runs the detect-secrets program found on PATH over project files.",
]);
