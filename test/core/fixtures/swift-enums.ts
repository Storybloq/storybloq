/**
 * T-567 P0: a pinned copy of the two closed Swift enums the Mac app decodes the
 * decisions projection with, from
 * ClaudeStoryModels/Sources/ClaudeStoryModels/DecisionsProjection.swift
 * (`RulingLifecycle` at line 9, `ResolutionKind` at line 20). A projection that
 * emits a value outside these lists cannot be read by a shipped Mac app. The
 * guard row in ruling-ended-citation.test.ts compares this copy with the Swift
 * source whenever that file is present.
 */
export const SWIFT_RULING_LIFECYCLES = ["accepted", "accepted-legacy", "superseded", "proposed", "withdrawn", "quarantined", "conflicted"] as const;
export const SWIFT_RESOLUTION_KINDS = ["current", "resolves-to", "competing", "cycle", "nonaccepted", "missing", "unreadable", "indeterminate"] as const;
