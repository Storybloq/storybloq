/**
 * ISS-1447: what the stored records say about a message's delivery, per recipient.
 *
 * A BEST-EFFORT OBSERVATION AT READ TIME, derived only from facts already stored
 * (the thread fold, the sender's idempotency receipt, the recipient's endpoint
 * record). Nothing is written and no mailbox directory is read.
 *
 * - `acked`: the recipient acknowledged the message. The only state that proves the
 *   recipient handled it.
 * - `polled`: the recipient's poll cursor is at or past this message's mailbox
 *   position. It does NOT prove this message was surfaced to the recipient: a poll
 *   that could not read the thread skips it and can still move the cursor past it.
 * - `queued`: the cursor has not reached this message's mailbox position.
 * - `parked`: the send was parked; no mail was published. Only the send reply
 *   reports it, from the send result itself.
 * - `unknown`: the stored records cannot show it; `reason` says why.
 */
import { resolveInitializedBusPaths } from "./admin.js";
import { listEndpoints } from "./endpoints.js";
import { foldBusThread } from "./fold.js";
import { readReceipt, type BusReceipt } from "./idempotency.js";
import type { BusPaths } from "./paths.js";
import type { BusEndpoint, BusMessagePayload, FoldedBusThread } from "./schemas.js";

export type BusDeliveryState =
  | { readonly state: "acked"; readonly disposition: string }
  | { readonly state: "parked" }
  | { readonly state: "unknown"; readonly reason: string }
  | { readonly state: "queued" | "polled"; readonly mailboxSeq: number; readonly cursor: number };

/** Only the newest messages of a thread are evaluated; older ones read unknown. */
export const DELIVERY_EVALUATION_CAP = 64;

export const DELIVERY_TEXT = {
  queued: "queued (the recipient has not polled past this message)",
  polled: "polled (the recipient has polled past this message)",
  parked: "parked",
  acked: (disposition: string) => `acked (${disposition})`,
  unknown: (reason: string) => `unknown (${reason})`,
  parkedReceipt: "the receipt says parked but the message is in the thread",
  notEvaluated: `not evaluated (older than the newest ${DELIVERY_EVALUATION_CAP} messages)`,
};

export function deliveryText(d: BusDeliveryState): string {
  switch (d.state) {
    case "acked": return DELIVERY_TEXT.acked(d.disposition);
    case "unknown": return DELIVERY_TEXT.unknown(d.reason);
    case "parked": return DELIVERY_TEXT.parked;
    case "queued": return DELIVERY_TEXT.queued;
    case "polled": return DELIVERY_TEXT.polled;
  }
}

/** Built once per request: endpoint records by id, and every id some endpoint succeeded. */
export interface DeliveryIndex {
  readonly byId: ReadonlyMap<string, BusEndpoint>;
  readonly succeeded: ReadonlySet<string>;
}

export function deliveryIndex(endpoints: readonly BusEndpoint[]): DeliveryIndex {
  const succeeded = new Set<string>();
  for (const e of endpoints) if (e.predecessorEndpointId) succeeded.add(e.predecessorEndpointId);
  return { byId: new Map(endpoints.map((e) => [e.endpointId, e])), succeeded };
}

export interface DeliveryDeps {
  readonly listEndpoints: (root: string) => Promise<{ endpoints: BusEndpoint[] }>;
  readonly readReceipt: (paths: BusPaths, endpointId: string, keyHash: string) => Promise<BusReceipt | null>;
}

const DEFAULT_DEPS: DeliveryDeps = { listEndpoints, readReceipt };

/** Rules 1 to 4 for one message. Never throws. */
export async function deliveryOf(
  paths: BusPaths,
  folded: FoldedBusThread,
  message: BusMessagePayload,
  index: DeliveryIndex,
  read: DeliveryDeps["readReceipt"] = readReceipt,
): Promise<BusDeliveryState> {
  const to = message.to;
  const ack = folded.acknowledgments.get(message.messageId);
  if (ack && ack.byEndpoint === to) return { state: "acked", disposition: ack.disposition };
  let receipt: BusReceipt | null;
  try {
    receipt = await read(paths, message.from.endpointId, message.idempotencyKeyHash);
  } catch {
    return { state: "unknown", reason: "receipt unreadable" };
  }
  // A parked receipt cannot bind to a message (the schema forbids its messageId),
  // so for a message PRESENT in the thread it is inconsistent evidence, never
  // proof that nothing was published. Parked comes only from the send result.
  if (receipt?.outcome === "parked") return { state: "unknown", reason: DELIVERY_TEXT.parkedReceipt };
  if (folded.state === "resolved") return { state: "unknown", reason: "thread resolved without an ack" };
  const recipient = index.byId.get(to);
  if (!recipient) return { state: "unknown", reason: "recipient endpoint not found" };
  if (recipient.retiredAt || index.succeeded.has(to)) return { state: "unknown", reason: "recipient endpoint retired or succeeded" };
  if (!receipt) return { state: "unknown", reason: "no receipt" };
  if (receipt.state !== "final") return { state: "unknown", reason: "delivery not final" };
  if (
    receipt.messageId !== message.messageId || receipt.threadId !== folded.thread.threadId ||
    receipt.toEndpoint !== to || receipt.payloadHash !== message.payloadHash || receipt.mailboxSeq === undefined
  ) {
    return { state: "unknown", reason: "receipt does not match the message" };
  }
  const cursor = recipient.lastPolledMailboxSeq;
  return { state: cursor >= receipt.mailboxSeq ? "polled" : "queued", mailboxSeq: receipt.mailboxSeq, cursor };
}

/** The thread view: the newest DELIVERY_EVALUATION_CAP messages evaluated, one index build. Never throws. */
export async function threadDelivery(
  root: string,
  folded: FoldedBusThread,
  deps: DeliveryDeps = DEFAULT_DEPS,
): Promise<Record<string, BusDeliveryState>> {
  const out: Record<string, BusDeliveryState> = {};
  const messages = folded.messages;
  const firstEvaluated = Math.max(0, messages.length - DELIVERY_EVALUATION_CAP);
  let paths: BusPaths;
  let index: DeliveryIndex;
  try {
    paths = await resolveInitializedBusPaths(root);
    index = deliveryIndex((await deps.listEndpoints(root)).endpoints);
  } catch {
    for (const m of messages) out[m.messageId] = { state: "unknown", reason: "bus records unreadable" };
    return out;
  }
  for (const [i, m] of messages.entries()) {
    out[m.messageId] = i < firstEvaluated
      ? { state: "unknown", reason: DELIVERY_TEXT.notEvaluated }
      : await deliveryOf(paths, folded, m, index, deps.readReceipt);
  }
  return out;
}

/** The send reply, for fresh sends and replays alike, read after the wake. Never throws. */
export async function sendDelivery(
  root: string,
  sent: { readonly threadId: string; readonly messageId: string | null; readonly parked: boolean },
  deps: DeliveryDeps = DEFAULT_DEPS,
): Promise<BusDeliveryState> {
  if (sent.parked || sent.messageId === null) return { state: "parked" };
  try {
    const folded = await foldBusThread(root, sent.threadId);
    const message = folded.messages.find((m) => m.messageId === sent.messageId);
    if (!message) return { state: "unknown", reason: "message not in the thread's verified prefix" };
    const paths = await resolveInitializedBusPaths(root);
    const index = deliveryIndex((await deps.listEndpoints(root)).endpoints);
    return await deliveryOf(paths, folded, message, index, deps.readReceipt);
  } catch {
    return { state: "unknown", reason: "bus records unreadable" };
  }
}
