import type { IssueSourceRefInput } from "../models/issue.js";

/** Canonical public update inputs, shared by handlers and typed adapters. */
export interface TicketUpdateInput {
  /** T-568: the owner line; "" clears it. */
  ownerLine?: string;
  /** ISS-1482: notes from field aliases applied before the handler (description read as impact, and so on). */
  aliasNotes?: readonly string[];
  status?: string;
  /** C-v4.1 commit 6: skip the opt-in completion check (gitState.requireCommitOnComplete). */
  noGitCheck?: boolean;
  title?: string;
  type?: string;
  phase?: string | null;
  order?: number;
  description?: string;
  blockedBy?: string[];
  /**
   * T-538: added to the stored prerequisites under the project lock, so two
   * concurrent additions both survive. Not with `blockedBy`; on a checkpoint,
   * only while it is pending.
   */
  addBlockedBy?: string[];
  crossNodeBlockedBy?: string[] | null;
  parentTicket?: string | null;
  citesRuling?: string[];
  clearCitesRulings?: boolean;
  /** ISS-1429: ruling ids added to the stored citations (a union), never replacing them. */
  addCitesRuling?: string[];
  /** T-486 U2-6: "withdrawn" closes the ticket as withdrawn rather than delivered. */
  resolutionKind?: string;
  reason?: string;
  priority?: string;
  waitingOn?: string;
}

export interface IssueUpdateInput {
  /** ISS-1482: notes from field aliases applied before the handler (description read as impact, and so on). */
  aliasNotes?: readonly string[];
  status?: string;
  title?: string;
  severity?: string;
  impact?: string;
  resolution?: string | null;
  components?: string[];
  relatedTickets?: string[];
  location?: string[];
  sourceRefs?: IssueSourceRefInput[];
  order?: number;
  phase?: string | null;
  citesRuling?: string[];
  clearCitesRulings?: boolean;
  /** ISS-1429: ruling ids added to the stored citations (a union), never replacing them. */
  addCitesRuling?: string[];
  resolutionKind?: string;
  duplicateOf?: string;
  /** A disposition value, or null to clear it with its evidence. */
  disposition?: string | null;
  dispositionReason?: string;
  dispositionRef?: string;
  priority?: string;
  waitingOn?: string;
}

export interface NoteUpdateInput {
  content?: string;
  title?: string | null;
  tags?: string[];
  clearTags?: boolean;
  status?: string;
  mode?: "replace" | "append";
  confirmReplace?: boolean;
}

/** How the caller spells the two ways past the note replace guard, for its refusal text. */
export interface NoteUpdateHatches {
  confirm: string;
  append: string;
}
