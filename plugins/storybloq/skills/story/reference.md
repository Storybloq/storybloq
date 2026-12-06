# storybloq Reference

## CLI Commands

### JSON output envelope

`--format json` returns `{"version":1,"data":...}` or `{"version":1,"error":{"code":...,"message":...}}`. Partial loads add `warnings` and exit 3. `--raw` emits only `data`, keeps error envelopes, drops partial-load warnings; the exit code still signals them. Exceptions: `gc`, `conflicts list/show`, `resolve`, and `team reserve` return `{"ok","data"}`; `team init` and `team setup` return bare objects; `session list/show` have their own text/json shapes; Bus commands use their versioned wire format. These reject `--raw` before execution. `--help` names each command's shape. Round-trip description/impact/content via JSON: markdown fences grow through `update --stdin`; updates strip them and warn.

Run `storybloq <command>`. Positionals follow the command; ? marks optional flags. `<command> --help` gives value types and choices; `storybloq reference --format json` gives full usage strings.

- **init** (--name?, --force?, --type?, --language?, --node?, --format?) - Initialize a new .story/ project
- **status** (--format?, --client-task-id?, --compact?) - Project summary: phase statuses, ticket/issue counts, blockers. --compact: JSON only, ignores --format. Drops archivedNotes, deprecatedLessons, issueFlow.semantics; trims activeSessions/resumableSessions/expiredLeaseSessions records to sessionId, sourceDir, state, mode, ownerTask, leaseState, leaseExpiresAt, compactPending; trims bus to enabled, daemonState, deliveryMode, pendingMessages, unacknowledgedCritical, nextActions.
- **ticket list** (--status?, --phase?, --type?, --priority?, --waiting-on?, --format?, --node?) - List tickets with optional filters
- **ticket get <id>** (--format?) - Get ticket details by ID
- **ticket next** (--format?, --count?) - Suggest next ticket(s) to work on
- **ticket blocked** (--format?) - List blocked tickets with their blocking dependencies
- **ticket create** (--title, --type, --phase?, --description?, --stdin?, --parent-ticket?, --blocked-by?, --cites-ruling?, --priority?, --waiting-on?, --format?, --node?, --commit?) - Create a new ticket
- **ticket update <id>** (--status?, --title?, --type?, --phase?, --order?, --description?, --stdin?, --parent-ticket?, --keep-absent?, --node?, --force?, --clear-cites-rulings?, --resolution-kind?, --reason?, --blocked-by?, --add-blocked-by?, --cross-node-blocked-by?, --cites-ruling?, --priority?, --waiting-on?, --git-check?, --format?, --commit?) - Update a ticket
- **ticket meta <operation> <id> [path] [value]** (--format?, --commit?) - Get, set, or unset custom passthrough metadata on a ticket
- **ticket delete <id>** (--force?, --hard?, --format?, --commit?) - Delete a ticket
- **checkpoint enable** (--immutable-evidence?, --format?, --commit?) - Turn owner checkpoints on (schemaVersion 4; 5 with --immutable-evidence; a team ledger must merge them first)
- **checkpoint create** (--title, --owner, --kind, --question?, --criteria?, --evidence-ref?, --phase?, --description?, --blocked-by?, --parent-ticket?, --evidence-mode?, --actor?, --format?, --commit?) - Create an owner checkpoint ticket. Needs `checkpoint enable` first.
- **checkpoint attach <id>** (--owner, --kind, --question?, --criteria?, --evidence-ref?, --evidence-mode?, --actor?, --format?, --commit?) - Make an open, unclaimed ticket a checkpoint
- **checkpoint evidence <id>** (--generation, --revision, --digest, --file, --actor?, --format?, --commit?) - Add an evidence revision to an immutable checkpoint; voids its answer
- **checkpoint resolve <id>** (--generation, --revision, --digest, --actor?, --response, --artifact-ref?, --ruling?, --ruling-scope-tag?, --client-task-id?, --format?, --commit?) - Answer a checkpoint. An acceptance needs artifactRef. Names the reviewed state; a stale one is refused
- **checkpoint change <id>** (--generation, --revision, --digest, --actor?, --kind, --question?, --criteria?, --evidence-ref?, --format?, --commit?) - Change what a checkpoint asks; voids its answer
- **checkpoint reopen <id>** (--generation, --revision, --digest, --actor?, --reason?, --format?, --commit?) - Withdraw a checkpoint's answer; kept in history
- **checkpoint retire <id>** (--generation, --revision, --digest, --actor?, --reason, --format?, --commit?) - Retire a checkpoint, releasing dependents; needs a reason
- **checkpoint resolve-conflict <id>** (--use?, --field?, --value?, --actor?, --format?, --commit?) - Settle a merge conflict on a checkpoint; a selected approval returns to pending (CLI-only)
- **checkpoint list** (--state?, --format?) - Owner checkpoints with the state a change must name (CLI-only)
- **issue list** (--status?, --severity?, --component?, --phase?, --disposition?, --actionable?, --non-actionable?, --resolution-kind?, --priority?, --waiting-on?, --format?) - List issues with optional filters
- **issue get <id>** (--format?) - Get issue details by ID
- **issue create** (--title, --severity, --impact?, --stdin?, --phase?, --dedupe-key?, --created-by?, --components?, --related-tickets?, --location?, --source-ref?, --cites-ruling?, --priority?, --waiting-on?, --format?, --commit?) - Create a new issue
- **issue update <id>** (--status?, --title?, --severity?, --impact?, --stdin?, --resolution?, --order?, --phase?, --keep-absent?, --clear-cites-rulings?, --components?, --related-tickets?, --location?, --source-ref?, --cites-ruling?, --resolution-kind?, --duplicate-of?, --disposition?, --reason?, --ref?, --clear-disposition?, --priority?, --waiting-on?, --format?, --commit?) - Update an issue
- **issue meta <operation> <id> [path] [value]** (--format?, --commit?) - Get, set, or unset custom passthrough metadata on an issue
- **issue delete <id>** (--hard?, --format?, --commit?) - Delete an issue
- **phase list** (--format?, --node?) - List all phases with derived status
- **phase current** (--format?) - Show current (first non-complete) phase
- **phase tickets** (--phase, --format?) - List tickets in a specific phase
- **phase create** (--id, --name, --label, --description, --summary?, --after?, --at-start?, --node?, --format?, --commit?) - Create a new phase
- **phase rename <id>** (--name?, --label?, --description?, --summary?, --format?, --commit?) - Rename/update phase metadata
- **phase move <id>** (--after?, --at-start?, --format?, --commit?) - Move a phase to a new position
- **phase delete <id>** (--reassign?, --format?, --commit?) - Delete a phase
- **handover list** (--format?) - Handover filenames, newest first
- **handover latest** (--count?, --brief?, --priming?, --as?, --format?) - Newest handovers
- **handover get <filename>** (--format?) - One handover
- **handover create** (--content?, --stdin?, --slug?, --format?, --commit?, --continues?, --new-line?, --role?, --from?, --absorbs?, --as?) - Create a handover
- **handover template** (--override?, --as?, --new-line?, --role?, --from?, --format?) - Scaffold a handover
- **handover lines** (--all?, --format?) - Tips, forks and broken links
- **handover continue [<file>]** (--default?, --fork?, --as?, --format?) - Set this session's handover line
- **blocker list** (--format?) - List all roadmap blockers
- **blocker add** (--name, --note?, --format?, --commit?) - Add a new blocker
- **blocker clear** (--name, --note?, --format?, --commit?) - Clear (resolve) a blocker
- **note list** (--status?, --tag?, --format?) - List notes with optional status/tag filters
- **note get <id>** (--format?) - Get a note by ID
- **note create** (--content?, --title?, --stdin?, --tags?, --format?, --commit?) - Create a new note
- **note update <id>** (--content?, --title?, --clear-tags?, --status?, --stdin?, --mode?, --confirm-replace?, --tags?, --format?, --commit?) - Update a note
- **note delete <id>** (--hard?, --format?, --commit?) - Delete a note
- **lesson list** (--status?, --tag?, --source?, --format?) - List lessons with optional status/tag/source filters
- **lesson get <id>** (--format?) - Get a lesson by ID
- **lesson digest** (--format?, --limit?, --select?) - Ranked digest of active lessons. --limit/--select: one-line-per-lesson form; --select is phase:<id>/component:<name>/item:<id>, falls back to --limit.
- **lesson create** (--title, --content?, --context, --source, --supersedes?, --stdin?, --tags?, --format?, --commit?) - Create a new lesson
- **lesson update <id>** (--title?, --content?, --context?, --clear-tags?, --status?, --stdin?, --tags?, --format?, --commit?) - Update a lesson
- **lesson reinforce <id>** (--format?, --commit?) - Reinforce a lesson: increment count and update lastValidated
- **lesson delete <id>** (--hard?, --format?, --commit?) - Delete a lesson
- **capability list** (--status?, --skip-check?, --digest?, --full?, --format?) - List the capability inventory with each entry's EFFECTIVE status: the stored flag folded with a freshness check against HEAD. --status filters on the effective status
- **capability get <id>** (--skip-check?, --format?) - Show one capability: contract, entry points, surfaces, the rulings and items behind it, and its findings
- **capability match** (--path?, --title?, --phase?, --format?) - Find capabilities a task may already be covered by, from its paths, title or phase. Bounded to the inventory and says so: no match never means no implementation exists
- **capability add** (--id, --name, --summary, --entry, --contract, --example?, --cli?, --mcp-tool?, --app?, --surface-file?, --ruling?, --item?, --term?, --status?, --skip-check?, --format?, --commit?) - Add a capability. Stamps the checkpoint at HEAD, recording that the entry points were read
- **capability update <id>** (--name?, --summary?, --entry?, --contract?, --example?, --cli?, --mcp-tool?, --app?, --surface-file?, --ruling?, --item?, --term?, --clear?, --status?, --skip-check?, --format?, --commit?) - Edit a capability. Supplied list flags replace stored lists; the checkpoint is never touched (an edit is not an inspection)
- **capability check** (--stamp?, --stamp-all?, --clear-pending?, --fetch?, --format?) - Check every capability against HEAD; --stamp re-records the checkpoint after re-reading an entry. Refused for a structural finding, which a new sha would hide
- **capability defer <id>** (--note, --issue?, --format?, --commit?) - Record owed work on a capability as a pending note: it stays current, renders pending first, and a stamp is refused until --clear-pending
- **capability restore <id>** (--from, --expect, --format?, --commit?) - Restore one capability entry to its projection at --from, refused unless it still matches its projection at --expect. Rewrites only that entry, never deletes
- **projection write** (--format?, --commit?) - Regenerate the decisions projection the Mac app reads, with a full freshness check; ruling, capability and term writes and the CLI status refresh it structurally
- **term list** (--core?, --thin?, --digest?, --format?) - List the glossary: what a word means here, and what it is not. Advisory throughout, so nothing here renames, rewrites or refuses on a term
- **term get <id>** (--format?) - Show one term: its definition, the distinction that matters, and the capabilities and rulings behind it
- **term match** (--text, --format?) - Which glossary terms appear in a piece of text. Whole-word and case-insensitive; a match SUGGESTS a term and changes nothing
- **term check** (--format?) - Check every term's capability and ruling links, and flag the thin entries: no distinction, or no capability link
- **term add** (--id, --term, --definition, --distinction?, --alias?, --capability?, --ruling?, --core?, --added-by?, --format?, --commit?) - Add a term. One word belongs to one entry, so a name another entry already owns is refused rather than shared
- **term update <id>** (--term?, --definition?, --distinction?, --alias?, --capability?, --ruling?, --core?, --added-by?, --clear?, --clear-pending?, --format?, --commit?) - Edit a term. Supplied list flags replace the stored lists
- **term defer <id>** (--note, --format?, --commit?) - Record owed work on a term as a pending note, rendered pending first until term update --clear-pending
- **term restore <id>** (--from, --expect, --format?, --commit?) - Restore one term to its projection at --from, refused unless it still matches its projection at --expect. Rewrites only that term, never deletes
- **ledger restore <path>** (--from, --expect, --format?, --commit?) - Restore one ruling, note or issue file to its bytes at --from, refused unless it still matches its projection at --expect. Never deletes; an accepted ruling is never rewritten
- **brief <id>** (--budget?, --rebase?, --reason?, --by?, --format?, --commit?) - The context brief for a ticket or issue: binding and suggested rulings, capabilities, terms, lessons, and what discovery could not see. Read-only. --rebase adopts a session's provisional context manifest after recovery
- **term remove <id>** (--format?, --commit?) - Remove a term. Refused while a capability references it: the other file is never edited to make this possible
- **ruling list** (--scope-tag?, --superseded?, --status?, --format?) - List rulings, optionally filtered by scope tag, superseded state or lifecycle status; --format md renders the Decisions listing
- **ruling get <id>** (--format?) - Get a ruling by ID with its lifecycle, revision digest and chain status
- **ruling create** (--text, --attribution, --date, --scope-tag?, --cites?, --client-task-id?, --context?, --alternatives?, --consequences?, --reconsider-when?, --format?, --commit?) - Record a ruling verbatim; --cites adds its id to each named ticket or issue in the same transaction; narrative flags are recorded beside the text, never inside it
- **ruling supersede <id>** (--with?, --text?, --attribution?, --date?, --scope-tag?, --client-task-id?, --branch?, --context?, --alternatives?, --consequences?, --reconsider-when?, --format?, --commit?) - Supersede a ruling: link an existing one with --with, or record a new superseding ruling; --branch knowingly records a second successor
- **ruling propose** (--text, --attribution, --date, --scope-tag?, --for?, --proposes-to-supersede?, --client-task-id?, --context?, --alternatives?, --consequences?, --reconsider-when?, --format?, --commit?) - Propose a ruling. A proposal binds nothing until accepted; drafting a replacement revokes nothing. --for names the items that gain the citation at accept
- **ruling accept <id>** (--revision, --attribution, --date, --branch?, --client-task-id?, --format?, --commit?) - Accept a proposed ruling: records a claim of authority and cites it from every --for item in one transaction. --revision is the digest of what was reviewed, not proof of who approved
- **ruling withdraw <id>** (--reason?, --client-task-id?, --format?, --commit?) - Withdraw a proposed ruling; proposed records only, an accepted ruling is superseded instead
- **ruling complete <id>** (--reason, --client-task-id?, --format?, --commit?) - Record that an accepted ruling has done its job (ending kind spent); it stays accepted but no longer binds
- **ruling expire <id>** (--reason, --date?, --client-task-id?, --format?, --commit?) - Record that an accepted ruling's time ran out (ending kind expired), dated today or --date
- **duet spawn** (--name?, --pen?, --bounds?, --arrangement?, --model?, --dir?, --role?, --permission-mode?, --terminal?, --auto-load?, --pen-task-id?, --continue?, --print?, --recover?, --open-line?, --format?) - Start a duet worker: mints its id, creates arrangement and coordination (auto needs --bounds), writes role and handshake, opens /story. Permission mode auto (bypass under a bypass pen); --model defaults to opus (the hands tier). A --dir without .story uses the pen's board. Auto spawns open its handover line, manual ones advise; --continue <file> joins one; --recover lists interrupted spawns
- **arrangement compact <id>** (--client-task-id?, --format?, --commit?) - Compact an arrangement's coordination checkpoint: resolved assignments keep their last event, overflow moves to an archive list. Pen only
- **arrangement rotate <id>** (--client-task-id?, --format?, --commit?) - Close an arrangement at capacity and carry its open assignments, verified session and earmarks into a successor. Pen only
- **arrangement rebind <id>** (--role, --to, --client?, --evidence, --client-task-id?, --format?, --commit?) - Owner-authorized succession: a successor with one party replaced carries the checkpoint and earmarks, never the nonce, receipts or session; the original is closed. An attributed claim; liveness is machine-local
- **validate** (--integrity-only?, --format?) - Reference, schema, source-provenance, and loader-independent JSON checks
- **snapshot** (--quiet?, --format?, --commit?) - Save current project state for session diffs
- **recap** (--format?) - Session diff: changes since last snapshot + suggested actions
- **export** (--phase?, --all?, --format?) - Self-contained project document for sharing
- **recommend** (--format?, --count?, --with-actionability?) - Context-aware work suggestions
- **reference** (--format?) - Print CLI command and MCP tool reference
- **selftest** (--format?) - Run integration smoke test: create/update/delete cycle across all entity types
- **health** (--only?, --refresh?, --format?) - Tooling check: auto-compact window, CLI version, Codex review bridge, /story skill, cross-session messaging, duplicate hook rows
- **codex-review <kind>** (--session, --format?) - Run native Codex plan or code review for an autonomous session
- **setup-review <gate|run|status>** (--setup?, --backend?, --new-cycle?, --reason, --skipped?) - Setup plan review
- **setup-apply** (--setup?, --resume?, --resolve?) - stdin payload; --setup with --resume/--resolve
- **setup-report** (--setup, --historical?) - Live or frozen report
- **setup-verify** (--ticket, --resolve?, --argv?, --drop?, --owner-words?, --run?, --reopen?) - Verify; --resolve needs --owner-words, --run
- **session intel-start** (--client?) - Capture the auto-compact setting for the current process era (SessionStart hook)
- **session intel-prompt** (--client?) - Sample context pressure and emit additionalContext at imperative pressure (UserPromptSubmit hook)
- **session alert** (--handovers?, --where?, --covered-by?, --imperative-pct?, --imperative-headroom?, --reset-thresholds?, --client-task-id?, --format?) - Session handover rule, cover or threshold override; no flags shows them
- **session intel** (--session-id?, --transcript?, --caller-model?, --full?, --client-task-id?, --format?) - Context usage, expected auto-compact point and its source, pressure (ok/advisory/imperative/compact-needed), session facts. No .story/ needed. --transcript: <project>/<sessionId>.jsonl in Claude's projects dir, a regular file
- **setup** (--client?, --skip-hooks?, --skip-skill?) - Install Storybloq skill, MCP, and hooks for Claude, Codex, or both
- **setup-skill** (--skip-hooks?) - Compatibility alias for `storybloq setup --client claude`
- **update** (--client?) - Install the newest storybloq into the running Node's prefix, re-run setup for your AI clients, and say when to restart (on Windows it prints the two manual steps instead)
- **triage** (--older-than?, --severity?, --component?, --status?, --orphan?, --unphased?, --disposition?, --title-matches?, --resolution-matches?, --ids?, --resolve?, --reason?, --kind?, --set-disposition?, --ref?, --relate?, --set-phase?, --set-resolution-kind?, --apply?, --force?, --format?) - Bulk issue triage: selectors pick open issues for one action; dry run unless --apply (one transaction; over 50 needs --force). Earmarked, in-progress, conflicted and deleted issues are protected
- **reconcile** (--dry-run?, --ci?, --rebalance-ranks?, --format?) - Detect and fix duplicate displayIds across all entity types
- **conflicts list** (--format?) - List all items with unresolved merge conflicts
- **conflicts show <id>** (--format?) - Show field-level conflict detail for an item
- **resolve <target>** (--field?, --use?, --value?, --id?, --group?, --invariant?, --rename?, --drop-alias?, --keep?, --receipt?, --receipt-conflict?, --format?) - Resolve merge conflicts on a .story/ item
- **board-id init** (--format?) - Mint this board's id; commits only config.json
- **board-id adopt** (--ref?, --format?) - Take the default branch's board id
- **receipt add <target>** (--kind, --sha, --result, --base?, --unit?, --covers?, --built-from?, --built-clean?, --built-dirty?, --supersedes?, --data?, --command?, --evidence?, --repo?, --commit?, --format?) - Append a proof receipt
- **receipts <id>** (--page?, --sha?, --range?, --format?) - Page receipts; check <id>: landing readiness
- **proof <ref>** (--page?) | **proof non-code add <ref>** (--reason, --commit?, --format?) - Item proof; non-code add|remove|list edits that list
- **merge-driver <ancestor> <ours> <theirs> <pathname>** (--protocol?) | **merge-driver** (--protocol?, --capabilities) - Git merge driver for .story/ JSON files (registered via team setup)
- **team init** (--claim-staleness-hours?, --id-allocator?, --format?) - Enable team mode on this project
- **team setup** (--format?) - Install the git merge driver and .gitattributes for team mode
- **team doctor** (--ci?, --format?) - Run team health checks on the project
- **team reserve <type>** (--count?, --format?) - Reserve display IDs via remote git refs
- **gc** (--apply?, --force?, --retention-days?, --format?) - Remove tombstoned files past retention period
- **repair** (--dry-run?, --canonicalize-refs?) - Fix stale references in .story/ data
- **migrate** (--dry-run?, --format?) - Migrate config schema to the latest version
- **dispatch [ids..]** (--format?, --recommend?, --all?, --count?, --yes?, --dry-run?) - Dispatch work to Agent View background sessions
- **bus init** (--format?) - Low-level initializer: enable the local Storybloq Bus v2 for this project (prefer `storybloq bus setup`). Fresh v2 runtime only; a v1 runtime refuses with `upgrade_required`, and `bus setup` runs the guided drain/upgrade.
- **bus setup** (--client?, --task-id?, --surface?, --delivery?, --wake?, --session-name?, --transport-address?, --replace?, --force-archive?, --format?) - Connect this task to the Bus (idempotent, resumable): inits or upgrades the runtime, joins this task's endpoint, enables guarded on-boundary hooks under hook delivery. --replace <endpoint-id> takes over a proven-offline endpoint and its mail. --force-archive overrides unread noncritical v1 delivery, v1->v2 upgrade only.
- **bus auto-attach <state>** (--client?, --task-id?, --surface?, --force-archive?, --format?) - Turn per-session Bus auto-attach on or off (default off). `on` runs `bus setup` once and sets the flag; each new session then attaches at SessionStart, taking a proven-dead peer's slot and mail. `off` clears it, keeping runtime and endpoints.
- **bus join [legacy-role]** (--client?, --task-id?, --surface?, --replace?, --format?) - Deprecated: roles are now per-message, so the legacy role argument is ignored. Use `storybloq bus setup`.
- **bus leave** (--endpoint?, --client?, --task-id?, --format?) - Retire the Bus endpoint owned by this task
- **bus endpoint retire <endpoint-id>** (--force, --reason, --format?) - Force-retire an endpoint with unknown liveness
- **bus send** (--endpoint?, --client?, --task-id?, --thread?, --thread-kind?, --predecessor-thread?, --to?, --kind, --severity?, --body, --idempotency-key, --in-reply-to?, --issue?, --ticket?, --commit?, --ci-run?, --file?, --format?) - Create a Bus thread or send a reply. `--to` is ignored: routing targets the sole peer.
- **bus poll** (--endpoint?, --client?, --task-id?, --limit?, --wait?, --timeout?, --format?) - Poll unacknowledged messages for the task-bound endpoint. --limit caps messages, wait drain included. --wait blocks until a message or --timeout (v2 only); exit 0 = message delivered, 4 = timed out, 5 = another --wait owns this endpoint.
- **bus ack <message-id>** (--endpoint?, --client?, --task-id?, --disposition, --reason?, --format?) - Record delivery disposition for one Bus message
- **bus status** (--format?) - Show concise Bus runtime state
- **bus doctor** (--format?) - Validate Bus storage, endpoint, and mailbox integrity
- **bus check** (--ship, --format?) - Run the critical Bus release gate
- **bus export <thread-id>** (--format?) - Explicitly export one Bus transcript
- **node add <name>** (--path, --stack?, --role?, --kind?, --summary?, --depends-on?, --link?, --format?, --commit?) - Add a federation node to an orchestrator project
- **node link [orchestrator]** (--format?, --commit?) - Record which orchestrator this project belongs to (run from the node)
- **node update <name>** (--path?, --stack?, --role?, --kind?, --summary?, --clear-depends-on?, --clear-links?, --depends-on?, --link?, --format?, --commit?) - Update a federation node's metadata
- **node remove <name>** (--force?, --prune?, --format?, --commit?) - Remove a federation node from an orchestrator project
- **arrangement coordinate <id>** (--json, --client-task-id?, --format?, --commit?) - Record a pen-owned duet coordination operation
- **arrangement list** (--lifecycle?, --format?) - List arrangements
- **arrangement get <id>** (--format?) - Get an arrangement
- **arrangement create** (--unreachability-irreversible, --unreachability-reversible?, --bounds?, --party?, --format?, --commit?) - Create a new arrangement
- **arrangement update <id>** (--lifecycle?, --party?, --handovers?, --where?, --format?, --commit?) - Update an arrangement
- **bus endpoint list** (--format?) - List endpoints with their wake configuration and last wake outcome
- **bus hooks enable** (--client?, --format?) - Opt this project into guarded SessionStart and Stop delivery
- **bus hooks disable** (--client?, --format?) - Disable guarded Bus hook delivery for this project
- **bus redeliver** (--endpoint?, --client?, --task-id?, --predecessor-thread, --refused-entry-hash, --format?) - Redeliver a hop-cap-parked, never-dropped Bus message onto a fresh successor thread
- **bus thread show <thread-id>** (--endpoint?, --client?, --task-id?, --format?) - Show an integrity-verified participant thread
- **bus thread update <thread-id>** (--endpoint?, --client?, --task-id?, --action, --reason?, --resolution?, --commit?, --ci-run?, --format?) - Park, resolve, or reopen a participant thread
- **config set-overrides** (--json?, --clear?, --deep?, --format?, --commit?) - Set or clear recipe overrides in config.json
- **config set-federation** (--allow-node-writes?, --format?, --commit?) - Set federation settings (orchestrator only)
- **earmark get <ref>** (--format?, --node?) - Get the earmark on a ticket or issue
- **earmark reserve <ref>** (--role, --arrangement?, --format?, --node?, --commit?) - Reserve a ticket or issue for a role, pending pickup
- **earmark assign <ref>** (--to, --role, --arrangement?, --format?, --node?, --commit?) - Assign a ticket or issue's earmark directly to a live session (direct, or reserved -> assigned)
- **earmark release <ref>** (--arrangement?, --format?, --node?, --commit?) - Release (clear) a ticket or issue's earmark
- **feedback list** (--category?, --format?) - List community feedback
- **feedback create** (--title, --category?, --body?) - Create new feedback (opens browser)
- **feedback vote <number>** - Vote on feedback (opens browser)
- **gate-ack list** (--arrangement?, --ticket?, --format?) - List gate-acks
- **gate-ack get <id>** (--format?) - Get a gate-ack
- **gate-ack create** (--arrangement, --gate, --ticket, --plan-file?, --from-staged?, --codex-session-id?, --verdict?, --rounds?, --deltas?, --format?, --commit?) - Create a gate-ack
- **gate-ack contest <id>** (--reason, --format?, --commit?) - Mark a gate-ack contested (record + surfaced flag only)
- **land <sha>** (--remote?, --branch?, --repo?, --item?, --secrets-scan?, --trailer-pattern?, --hygiene-pattern?, --format?) - Push one reviewed commit or base..head after checks
- **landings** (--since?, --limit?, --format?) - Commits that touched tickets/issues, with review coverage (CLI-only)
- **node list** (--format?) - List configured nodes
- **review-stats** (--fleet?, --open-window?, --close-window?, --contract?, --format?) - Review efficiency metrics over review verdict artifacts
- **session compact-prepare** (--client?) - Prepare session for compaction (PreCompact hook)
- **session resume-prompt** (--codex-hook-json?) - Output resume instruction after compaction (SessionStart hook)
- **session clear-compact [sessionId]** (--force?) - Clear stale compact marker (admin)
- **session stop [sessionId]** - Stop an active session (admin)
- **session list** (--status?, --format?) - List sessions on disk (admin)
- **session show <sessionId>** (--format?, --events?) - Show details of a session (admin)
- **session repair [sessionId]** (--dry-run?, --all?, --yes?) - Supersede orphaned sessions (admin)
- **session delete <sessionId>** (--yes?) - Delete a session directory (admin, destructive)
- **session health [sessionId]** - Derive and display session health state
- **session watch [sessionId]** (--events?, --quiet?) - Stream session health state changes
- **session milestone <kind>** (--gate-name?, --note?, --client-task-id?, --format?) - Report a self-described work milestone for presence display (duet/arrangement sessions)
- **roster start** (--stdin?, --client-task-id?, --agent-id?, --session-id?, --description?, --format?) - Start (or restart) a seat on the roster: a session or one of its subagents. JSON envelope; no_project outside a ledger
- **roster heartbeat** (--stdin?, --client-task-id?, --agent-id?, --generation, --format?) - Refresh a running seat's lastSeenAt; --generation from the start result is required
- **roster end** (--stdin?, --client-task-id?, --agent-id?, --generation, --state, --format?) - End a seat with a terminal state (completed/failed/killed/detached); --generation required
- **roster list** (--all?, --format?) - List seats (Bus endpoints merged): running by default, every seat including terminal ones with --all
- **team config show** (--format?) - Show current team configuration
- **team config set <key> <value>** (--format?) - Set a team configuration value
- **ticket move <id>** (--after?, --before?, --format?, --commit?) - Move a ticket relative to another (fractional rank)
- **ticket unclaim <id>** (--format?, --commit?) - Remove claim from a ticket
- **ticket start <id>** (--force?, --format?, --commit?) - Claim a ticket and set status to inprogress

## MCP Tools

The base tools below are registered in full mode (a .story/ project). The storybloq_bus_* tools are always registered there; with the Bus disabled or uninitialized they return setup guidance (`storybloq bus setup`), no MCP restart needed. Former names still work: storybloq_capability_<action>, storybloq_term_<action>, storybloq_ruling_<action>, storybloq_checkpoint_<action>, storybloq_earmark_<action>.

? marks optional arguments; handlers may require combinations per action. The client's tool schema gives types and constraints.

- **storybloq_status** (format?, clientTaskId?, compact?) - Project summary; markdown default, JSON includes session ownership/leases. clientTaskId enriches this session's presence; omitted, the environment identity is used. compact returns reduced JSON (fields: CLI status).
- **storybloq_roster_get** (format?, all?) - Seat roster: live sessions and subagents (Bus endpoints merged) with live/stale/terminal counts; terminal seats hidden unless all. Read-only; writes are CLI-only.
- **storybloq_phase_list** - All phases with derived status
- **storybloq_phase_current** - First non-complete phase
- **storybloq_phase_tickets** (phaseId, node?) - Leaf tickets for a specific phase
- **storybloq_ticket_list** (status?, phase?, type?, priority?, waitingOn?, node?) - List leaf tickets with optional filters
- **storybloq_ticket_get** (id, format?, withActionability?, receiptsPage?, proofPage?, candidate?, node?) - Get a ticket by ID
- **storybloq_ticket_meta_get** (id, path?) - Get custom passthrough metadata from a ticket
- **storybloq_ticket_next** (count?, node?) - Highest-priority unblocked ticket(s)
- **storybloq_ticket_blocked** (node?) - All blocked tickets with dependencies
- **storybloq_issue_list** (status?, severity?, component?, phase?, disposition?, actionable?, resolutionKind?, priority?, waitingOn?, format?, node?) - List issues with optional filters
- **storybloq_issue_get** (id, format?, withActionability?, receiptsPage?, proofPage?, candidate?, node?) - Get an issue by ID
- **storybloq_issue_meta_get** (id, path?) - Get custom passthrough metadata from an issue
- **storybloq_handover_list** - List handover filenames (newest first)
- **storybloq_handover_latest** (count?, brief?, priming?, format?, clientTaskId?) - Newest handovers
- **storybloq_handover_get** (filename, format?) - One handover
- **storybloq_handover_create** (content, slug?, commit?, clientTaskId?) - Create a handover
- **storybloq_blocker_list** - All roadmap blockers with status
- **storybloq_validate** (format?, integrityOnly?) - Reference, schema, source-provenance, and loader-independent JSON checks
- **storybloq_recap** - Session diff: changes since last snapshot
- **storybloq_recommend** (count?, node?) - Context-aware ranked work suggestions
- **storybloq_snapshot** (commit?) - Save current project state snapshot
- **storybloq_export** (phase?, all?) - Self-contained project document
- **storybloq_note_list** (status?, tag?) - List notes
- **storybloq_note_get** (id) - Get note by ID
- **storybloq_note_create** (content, title?, tags?, commit?) - Create note
- **storybloq_note_update** (id, content?, mode?, confirmReplace?, title?, tags?, status?, commit?) - Update note
- **storybloq_ticket_create** (title, type, phase?, description?, blockedBy?, parentTicket?, citesRuling?, priority?, waitingOn?, node?, commit?) - Create ticket
- **storybloq_ticket_update** (id, status?, title?, type?, order?, description?, phase?, parentTicket?, blockedBy?, addBlockedBy?, crossNodeBlockedBy?, force?, citesRuling?, clearCitesRulings?, resolutionKind?, reason?, priority?, waitingOn?, noGitCheck?, node?, commit?) - Update ticket
- **storybloq_ticket_meta_set** (id, path, value?, commit?) - Set custom passthrough metadata on a ticket
- **storybloq_ticket_meta_unset** (id, path, commit?) - Unset custom passthrough metadata from a ticket
- **storybloq_issue_create** (title, severity, impact, components?, relatedTickets?, location?, sourceRefs?, dedupeKey?, createdBy?, phase?, citesRuling?, priority?, waitingOn?, node?, commit?) - Create issue; optional review provenance and retry dedupe
- **storybloq_issue_update** (id, status?, title?, severity?, impact?, resolution?, components?, relatedTickets?, location?, sourceRefs?, order?, phase?, citesRuling?, clearCitesRulings?, resolutionKind?, duplicateOf?, disposition?, dispositionReason?, dispositionRef?, priority?, waitingOn?, node?, commit?) - Update issue
- **storybloq_issue_meta_set** (id, path, value?, commit?) - Set custom passthrough metadata on an issue
- **storybloq_issue_meta_unset** (id, path, commit?) - Unset custom passthrough metadata from an issue
- **storybloq_land** (sha, remote?, branch?, repo?, item?, trailerPatterns?, hygienePatterns?, noSecretsScan?) - As CLI land
- **storybloq_receipt_add** (target, kind, sha, result, base?, unitRef?, covers?, attestation?, supersedes?, data?, command?, evidence?, repo?, commit?) - Append a proof receipt
- **storybloq_phase_create** (id, name, label, description, summary?, after?, atStart?, commit?) - Create phase in roadmap
- **storybloq_lesson_list** (status?, tag?, source?) - List lessons
- **storybloq_lesson_get** (id) - Get lesson by ID
- **storybloq_lesson_digest** (limit?, select?) - Ranked digest of active lessons. limit/select; see CLI lesson digest.
- **storybloq_lesson_create** (title, content, context, source, tags?, supersedes?, commit?) - Create lesson
- **storybloq_lesson_update** (id, title?, content?, context?, tags?, status?, commit?) - Update lesson
- **storybloq_lesson_reinforce** (id, commit?) - Reinforce lesson: increment count and update lastValidated
- **storybloq_capability_match** (paths?, title?, phaseId?) - Find capabilities a task may already be covered by. Bounded to the inventory: no match never means no implementation exists
- **storybloq_capability_list** (status?, skipCheck?, digest?, full?) - List the inventory with each entry's effective status (stored flag folded with a freshness check against HEAD)
- **storybloq_capability_get** (id, skipCheck?) - Get one capability: contract, entry points, surfaces, rulings, items and findings
- **storybloq_capability_write** (action, id?, name?, summary?, entryPoints?, contract?, example?, cli?, mcp?, app?, files?, rulings?, items?, terms?, status?, skipCheck?, commit?, clear?) - Capabilities, write side: action add|update. add: Add a capability; stamps the checkpoint at HEAD, recording that its entry points were read; update: Edit a capability; supplied lists replace stored ones; the checkpoint is never touched
- **storybloq_capability_check** (stamp?, stampAll?) - Check every capability against HEAD; stamp re-records the checkpoint, refused for a structural or incomplete finding
- **storybloq_projection_write** (commit?) - Regenerate the decisions projection the Mac app reads, with a full freshness check. The status tool never writes it
- **storybloq_context_brief** (id, budget?) - The context brief for a ticket or issue: binding and suggested rulings with reasons, capabilities, terms, lessons, and what discovery could not see. Suggestions bind nothing
- **storybloq_term_match** (text) - Which glossary terms appear in a piece of text. Whole-word, case-insensitive and advisory: a match suggests a term and changes nothing
- **storybloq_term_list** (core?, thin?, digest?) - List the glossary, or its bounded names-only digest (core-first over the cap)
- **storybloq_term_get** (id) - Get one term: definition, distinction, and the capabilities and rulings behind it
- **storybloq_term_write** (action, id?, term?, definition?, distinction?, aliases?, capabilities?, rulings?, core?, addedBy?, commit?, clear?) - Glossary terms, write side: action add|update. add: Add a glossary term; a name another entry already owns is refused; update: Edit a glossary term; supplied lists replace the stored ones
- **storybloq_ruling_list** (scopeTag?, superseded?, status?) - List rulings, optionally filtered by scope tag, superseded state or lifecycle status
- **storybloq_ruling_get** (id) - Get a ruling by ID
- **storybloq_ruling_write** (action, text?, attribution?, date?, scopeTags?, cites?, clientTaskId?, context?, alternatives?, consequences?, reconsiderWhen?, commit?, id?, with?, branch?, proposesToSupersede?, proposedFor?, revision?, reason?) - Rulings, write side: action create|supersede|propose|accept|withdraw|complete|expire. create: Record a ruling verbatim; cites adds its id to each named ticket or issue in one transaction; supersede: Supersede a ruling with an existing one (`with`) or a new one; branch knowingly records a second successor; propose: Propose a ruling; binds nothing until accepted, revokes nothing while proposed; accept: Accept a proposed ruling; the revision is a digest of what was reviewed, not proof of who approved; withdraw: Withdraw a proposed ruling; proposed records only; complete: Record an accepted ruling as spent; it stays accepted but no longer binds; expire: Record an accepted ruling as expired, dated today or date
- **storybloq_selftest** - Integration smoke test: create/update/delete cycle
- **storybloq_health** (format?, only?, refresh?) - Tooling check: auto-compact window, CLI version, Codex review bridge, /story skill, cross-session message delivery. Works without .story/, read-only
- **storybloq_setup_apply** (payload?, resume?, setup?, resolutions?) - Payload, resume or resolutions; no .story/. First line [exit N]
- **storybloq_setup_report** (setup, historical?) - Live or frozen setup report
- **storybloq_setup_verify** (ticket, resolve?, argv?, drop?, ownerWords?, run?, reopen?) - Verify. First line [exit N]
- **storybloq_review_lenses_prepare** (stage, diff, changedFiles, ticketDescription?, reviewRound?, priorDeferrals?, sessionId?, target?) - Prepare multi-lens review on @storybloq/lenses: activation, secrets gate, context packaging, cited-ruling delivery, complete lens prompts
- **storybloq_review_lenses_synthesize** (stage?, lensResults, activeLenses, skippedLenses, reviewRound?, reviewId?, diff?, changedFiles?, sessionId?, citedRulingsUndelivered?) - Merge raw lens outputs into the ReviewVerdict envelope. Echo prepare's citedRulingsUndelivered here: without a sessionId it is a delivery hold's only route
- **storybloq_review_lenses_judge** (reviewVerdict?, convergenceHistory?) - Three-value verdict over synthesize's ReviewVerdict and the convergence history. Returns capReasons, coverageOnlyCap and uncoveredCoreLenses; report capReasons with the round, or a coverage cap routes like a findings cap
- **storybloq_autonomous_guide** (sessionId, action, clientTaskId?, takeover?, ownerGoneCandidateTakeover?, ownerGoneCandidateCancel?, mode?, reviewEffort?, ticketId?, targetWork?, report?) - Autonomous session orchestrator -- call at every decision point to drive PICK_TICKET through COMPLETE
- **storybloq_session_guard** (clientTaskId?) - Session ownership verdict: is anything running, and may I write? Reads only .story/sessions/, no ledger load
- **storybloq_session_milestone** (kind, gateName?, note?, clientTaskId?) - Self-reported implementing/gate-hold/blocked-external/reviewing milestone on this session's presence, never a computed verdict. gate-hold requires gateName. Lock contention or write failure is retryable.
- **storybloq_session_report** (sessionId) - Structured analysis of an autonomous session (works even if project state is corrupted)
- **storybloq_session_intel** (format?, sessionId?, transcript?, callerModel?, full?, clientTaskId?) - Context usage, expected auto-compaction point with provenance, pressure (ok/advisory/imperative/compact-needed) and session facts. Works without .story/; sessionId or transcript inspects another session read-only
- **storybloq_register_subprocess** (pid, cmd, category, sessionId) - Register a running subprocess so monitors can tell slow builds from hung agents
- **storybloq_unregister_subprocess** (pid, sessionId) - Unregister a subprocess after it completes (idempotent)
- **storybloq_bus_send** (endpointId, clientTaskId, threadId?, threadKind?, predecessorThreadId?, toRole?, messageKind, severity, body, refs?, inReplyTo?, idempotencyKey) - Send a task-bound advisory peer message; routes to the sole peer (toRole is deprecated and ignored)
- **storybloq_bus_redeliver** (endpointId, clientTaskId, predecessorThreadId, refusedEntryHash) - Redeliver a hop-cap-parked, never-dropped message onto a fresh successor thread; content is always the resolved refused artifact, never caller-supplied
- **storybloq_bus_poll** (endpointId, clientTaskId, limit?) - Poll a task-bound endpoint mailbox with peer-authority envelopes
- **storybloq_bus_ack** (endpointId, clientTaskId, messageId, disposition, reason?) - Record delivery disposition without resolving canonical work
- **storybloq_bus_thread_get** (endpointId, clientTaskId, threadId) - Read a participant thread's verified prefix and folded state
- **storybloq_bus_thread_update** (endpointId, clientTaskId, threadId, action, reason?, resolution?, evidence?) - Park, resolve, or evidence-reopen a participant thread
- **storybloq_node_list** - List configured federation nodes in an orchestrator project
- **storybloq_node_init** (node, type?, language?, force?, commit?) - Initialize .story/ in a federation child node from the orchestrator
- **storybloq_node_add** (name, path, stack?, role?, kind?, summary?, dependsOn?, links?, commit?) - Add a federation node to an orchestrator project's config
- **storybloq_node_update** (name, path?, stack?, role?, kind?, summary?, dependsOn?, clearDependsOn?, links?, clearLinks?, commit?) - Update a federation node's metadata (shallow-merge)
- **storybloq_arrangement_coordinate** (operation, commit?) - Record pen-observed duet coordination state; requires the current session and revision. Receipts are attributed evidence, not authentication.
- **storybloq_arrangement_get** (id, format?) - Get a duet/wave arrangement by ID
- **storybloq_arrangement_create** (bounds, parties, onIrreversibleWork, onReversibleWork?, commit?) - Create a duet/wave charter. identityAnchor must match a client task id (CLAUDE_CODE_SESSION_ID/CODEX_THREAD_ID), never a display name; it is not authentication.
- **storybloq_arrangement_update** (id, lifecycle, commit?) - Update an arrangement's lifecycle (active/suspended/closed)
- **storybloq_arrangement_rebind** (id, role, to, client?, evidence, clientTaskId?, commit?) - Owner-authorized succession into a successor with one party replaced; an attributed claim, not authentication; liveness is machine-local
- **storybloq_gate_ack_get** (id) - Get a duet-mode gate-ack record by ID
- **storybloq_gate_ack_create** (arrangement, gate, ticket, planFile?, fromStaged?, codexSessionId?, verdict?, rounds?, deltas?, commit?) - Pin acceptance of a declared plan-ack or pre-commit-ack gate; exactly one of planFile/fromStaged; ackRole comes from the gate.
- **storybloq_gate_ack_contest** (id, reason, commit?) - Record a contested acknowledgment and its reason; does not reopen the workflow.
- **storybloq_checkpoint_write** (action, id?, owner?, kind?, question?, criteria?, evidenceRefs?, actor?, evidenceMode?, commit?, generation?, revision?, digest?, title?, phase?, description?, blockedBy?, parentTicket?, reason?, response?, artifactRef?, rulingAttribution?, rulingScopeTags?, clientTaskId?) - Owner checkpoints, write side: action attach|change|create|reopen|resolve|retire. attach: Make an open, unclaimed ticket a checkpoint; change: Change what a checkpoint asks; voids its answer; create: Create an owner checkpoint ticket. Needs `checkpoint enable` first.; reopen: Withdraw a checkpoint's answer; resolve: Answer a checkpoint. An acceptance needs artifactRef.; retire: Retire a checkpoint, releasing dependents
- **storybloq_checkpoint_evidence** (id, generation, revision, digest, actor?, file, commit?) - Add an evidence revision to an immutable checkpoint; voids its answer
- **storybloq_earmark_get** (ref, node?) - Get the pick-exclusion earmark (if any) on a ticket or issue
- **storybloq_earmark_write** (action, ref?, role?, arrangement?, clientTaskId?, node?, commit?, to?) - Earmarks, write side: action reserve|assign|release. reserve: Reserve an item for a duet role pending pickup. Conflicts with another earmark; arrangement is required only if several active ones cover the item; assign: Place or convert an earmark to a live session matching the arrangement role. Converting a reservation requires the reserver or the arrangement pen; release: Release an earmark as its reserver or the pen of its authorizing arrangement; no-op when absent.

### MCP Tools (degraded mode)

With no .story/ project on the path, the MCP server starts degraded and registers only:

- **storybloq_session_guard** (clientTaskId?) -- the ownership verdict; the skill runs this Step 0.5 guard first
- **storybloq_session_intel** (format?, sessionId?, transcript?, callerModel?, full?, clientTaskId?) -- context usage and session facts without a project
- **storybloq_health** (format?, only?, refresh?) -- read-only tooling checks without a project
- **storybloq_init** (name, type?, language?) -- bootstrap a .story/ project, then register the full tool set
- **storybloq_setup_apply** (payload?, resume?, setup?, resolutions?) -- run an approved setup; the full tool set follows
- **storybloq_status** (format?) -- setup guidance, not a project summary

Destructive, admin, and git-integration workflows (delete, reconcile, conflicts, resolve, merge-driver, team, gc, repair, config, feedback) are CLI-only in both modes.

## Review verdict artifacts

Review JSON: `.story/sessions/<sessionId>/telemetry/reviews/<target>-<stage>-r<round>.json`. Generations after the first append `-g<generation>` before `.json`, keeping the `*-code-r*.json` glob; the payload carries it too. Redirects and plan-review rejects restart round numbering; old artifacts may mix pre-generation rounds whose colliding files were silently dropped.

### Joining a round to what produced it

`backendRunIdKind` scopes `backendRunId`; derive join quality from the ids, never store a possibly contradictory summary:

| Kind | Scope | Exact join requires |
|---|---|---|
| `codex-session` | Thread spanning turns | `backendTurnId` too |
| `agent-dispatch` | One dispatch/turn | Run id alone |
| `lens-review` | One review invocation | Run id alone |

A turn id without its parent run id, or a record with neither, joins nothing (`none`). Absence is never `exact`. `reviewAttemptId` identifies a round across state, artifact, and event sinks; deduplicate best-effort events by it. `itemAttemptId` identifies one work-item attempt across its rounds.

With `itemAttemptId`, `generation` tracks replans within that attempt: redirects advance it when numbering restarts. Without it, there was no work item; generation only prevents filename collisions among unrelated `unknown` targets. Never count those generations as attempts or replans.

### Reading absent values

Fields are optional; missing means unrecorded, not measured-empty or old: records can omit backend ids when none were supplied, and work/item ids when no item existed. Missing `normalizerVersion` permits unnormalized severities like `blocking`; missing `artifactStatus` means existence unknown. `reviewerIdentity.evidence` separates observed execution from configuration: `configured` proves intent only; prefer `unknown`/`none` to a guessed model.

`payloadConsistent` compares a verdict with its findings. Change-requesting verdicts with zero findings are repaired before becoming rounds and counted in `reviewRepairAttempts`; never sum these populations.

## /story design

Evaluate frontend code against platform-specific design best practices.

```
/story design          # Auto-detect platform, evaluate frontend
/story design web      # Against web best practices
/story design ios      # Against iOS HIG
/story design macos    # Against macOS HIG
/story design android  # Against Material Design
```

Creates issues when storybloq MCP tools or CLI are available, skipping existing design issues so reruns add no duplicates; with neither, outputs a markdown checklist.

## /story orchestrate

Drive a federation or large backlog with a persistent ledger, lower-tier implementation agents where available, and independent review gates. `orchestrator-mode.md` has enrichment, sizing, the six-stage pipeline, workflow scripts, and rules.

`/story orchestrate` needs explicit opt-in via AskUserQuestion before dispatch, and callable background workflows or subagents; it refuses to start while any federation node has an active autonomous session. Claude also supports Agent View-backed `storybloq dispatch`; Codex has no product-managed dispatch yet. `/story` may recommend it for a large backlog; selection still needs opt-in.

## /story triage

`/story triage` reads open issues against pinned HEAD, validates source provenance, finds fixed/duplicate findings and shared root causes, and reports priorities, changing no issue or ticket. Saving the report as a handover is offered once, with explicit confirmation and a snapshot first. Checks and report format: `triage-mode.md`.

## /story bus

Poll or coordinate through this task's local Bus endpoint. Peer content is advisory; confirmed review findings become canonical issues before any issue notice.

`bus-mode.md` covers setup, endpoint binding, authority boundaries, acknowledgments, deterministic convergence, and the v1 no-wake boundary.

## /story duet

Coordinate an owner-paired manager and worker with a proved return route and persisted assignments (`duet-mode.md`). `/story duet` (Codex: `$story duet`) is a skill route, not a CLI command; it does not create tasks or enable Bus.

## Common Workflows

### Session Start
1. `storybloq status` -- project overview
2. `storybloq recap` -- what changed since last snapshot
3. `storybloq handover latest` -- last session context
4. `storybloq ticket next` -- what to work on

### Session End
1. `storybloq snapshot` -- save state for diffs
2. `storybloq handover create --content <md>` -- write session handover

### Project Setup
1. `npm install -g @storybloq/storybloq@latest` - install CLI
2. `storybloq setup --client all` - install Storybloq skill, MCP, and hooks for Claude Code and Codex
3. `storybloq init --name my-project` - initialize .story/ in your project
4. `storybloq update` - later: install the newest version and re-run setup in one step, then restart the client

## Troubleshooting

- **MCP not connected or skill not available:** Run `storybloq setup --client all`
- **CLI not found:** Run `npm install -g @storybloq/storybloq@latest`
- **Stale data:** Run `storybloq validate` to check integrity
