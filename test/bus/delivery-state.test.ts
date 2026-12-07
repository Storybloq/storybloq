/**
 * ISS-1447: the send reply and the thread view carry a per-recipient delivery
 * state derived from stored facts only: queued, polled, acked, unknown, parked.
 * `polled` is the cursor contract (the recipient's poll cursor passed the
 * message's mailbox position), never proof of receipt; only `acked` is.
 */
import { randomUUID } from "node:crypto";
import { chmod, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

let atWake: (() => Promise<void>) | null = null;
vi.mock("../../src/bus/wake-runner.js", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    wakeAfterSend: async () => {
      if (atWake) await atWake();
      return { kind: "requested", wakeId: "wake-1" };
    },
  };
});

const { acknowledgeBusMessage, pollBus, updateBusThread, sendBusMessage } = await import("../../src/bus/index.js");
const { sendBusMessageWithWake } = await import("../../src/bus/send-with-wake.js");
const { updateEndpoint } = await import("../../src/bus/endpoints.js");
const { foldBusThread } = await import("../../src/bus/fold.js");
const { resolveInitializedBusPaths } = await import("../../src/bus/admin.js");
const { receiptPath, readReceipt } = await import("../../src/bus/idempotency.js");
const {
  DELIVERY_EVALUATION_CAP, DELIVERY_TEXT, deliveryOf, deliveryIndex, deliveryText, sendDelivery, threadDelivery,
} = await import("../../src/bus/delivery-state.js");
const { createBusFixture } = await import("./helpers.js");
const { runBusCli } = await import("./cli-harness.js");
const { registerBusTools } = await import("../../src/mcp/bus-tools.js");
type Fixture = Awaited<ReturnType<typeof createBusFixture>>;

const fixtures: Fixture[] = [];
afterEach(async () => {
  atWake = null;
  await Promise.all(fixtures.splice(0).map((f) => rm(f.root, { recursive: true, force: true })));
});
async function fixture(): Promise<Fixture> {
  const f = await createBusFixture("iss1447");
  fixtures.push(f);
  return f;
}

/** b (claude) sends to a (codex) on a new thread. */
function input(f: Fixture, key: string = randomUUID()) {
  return {
    endpointId: f.b.endpointId, clientTaskId: f.bTaskId, threadKind: "question" as const,
    messageKind: "question" as const, severity: "info" as const, body: "is it there", refs: { ciRun: "ci-1447" }, idempotencyKey: key,
  };
}
const send = (f: Fixture, key?: string) => sendBusMessageWithWake(f.root, input(f, key));
const poll = (f: Fixture, limit?: number) => pollBus(f.root, { endpointId: f.a.endpointId, clientTaskId: f.aTaskId, ...(limit ? { limit } : {}) });
type ThreadId = Parameters<typeof foldBusThread>[1];
const thread = async (f: Fixture, threadId: ThreadId) => threadDelivery(f.root, await foldBusThread(f.root, threadId));

describe("ISS-1447 delivery state", () => {
  it("R1: a recipient that has not polled reads queued, in the send reply and the thread", async () => {
    const f = await fixture();
    const sent = await send(f);
    expect(sent.delivery).toMatchObject({ state: "queued", cursor: 0 });
    expect((await thread(f, sent.threadId))[sent.messageId!]).toMatchObject({ state: "queued", cursor: 0 });
  });

  it("R2: after a poll it reads polled; a replay of the send reports polled", async () => {
    const f = await fixture();
    const key = randomUUID();
    const sent = await send(f, key);
    await poll(f);
    expect((await thread(f, sent.threadId))[sent.messageId!]).toMatchObject({ state: "polled" });
    const replay = await send(f, key);
    expect(replay.replayed).toBe(true);
    expect(replay.delivery.state).toBe("polled");
  });

  it("R3: acked wins, with its disposition, and stays acked after the next poll reclaims the pointer", async () => {
    const f = await fixture();
    const accepted = await send(f);
    const deferred = await send(f);
    await poll(f);
    await acknowledgeBusMessage(f.root, { endpointId: f.a.endpointId, clientTaskId: f.aTaskId, messageId: accepted.messageId!, disposition: "accepted" });
    await acknowledgeBusMessage(f.root, { endpointId: f.a.endpointId, clientTaskId: f.aTaskId, messageId: deferred.messageId!, disposition: "deferred", reason: "later" });
    await poll(f);
    expect((await thread(f, accepted.threadId))[accepted.messageId!]).toEqual({ state: "acked", disposition: "accepted" });
    expect((await thread(f, deferred.threadId))[deferred.messageId!]).toEqual({ state: "acked", disposition: "deferred" });
  });

  it("R4: a poll limited to one message: the first reads polled, the second queued", async () => {
    const f = await fixture();
    const first = await send(f);
    const second = await send(f);
    await poll(f, 1);
    expect((await thread(f, first.threadId))[first.messageId!]!.state).toBe("polled");
    expect((await thread(f, second.threadId))[second.messageId!]!.state).toBe("queued");
  });

  it("R5: an ack that lands during the wake makes the fresh send report acked", async () => {
    const f = await fixture();
    await updateEndpoint(f.root, f.a.endpointId, (current) => ({ ...current, wakePolicy: "idle" }));
    atWake = async () => {
      const got = await poll(f);
      await acknowledgeBusMessage(f.root, { endpointId: f.a.endpointId, clientTaskId: f.aTaskId, messageId: got.messages[0]!.message.messageId, disposition: "accepted" });
    };
    const sent = await send(f);
    expect(sent.wake).toBeDefined();
    expect(sent.delivery).toEqual({ state: "acked", disposition: "accepted" });
  });

  it("R6: a thread resolved without an ack reads unknown", async () => {
    const f = await fixture();
    const sent = await send(f);
    await poll(f);
    await updateBusThread(f.root, {
      endpointId: f.b.endpointId, clientTaskId: f.bTaskId, threadId: sent.threadId,
      action: "resolve", resolution: "Done elsewhere", evidence: { ciRun: "ci-1447-resolved" },
    });
    expect((await thread(f, sent.threadId))[sent.messageId!]).toEqual({ state: "unknown", reason: "thread resolved without an ack" });
  });

  it("R7: a retired or succeeded recipient reads unknown", async () => {
    const retired = await fixture();
    const a = await send(retired);
    await poll(retired);
    await updateEndpoint(retired.root, retired.a.endpointId, (c) => ({ ...c, retiredAt: new Date().toISOString(), retiredReason: "test" }));
    expect((await thread(retired, a.threadId))[a.messageId!]).toEqual({ state: "unknown", reason: "recipient endpoint retired or succeeded" });

    const succeeded = await fixture();
    const b = await send(succeeded);
    await poll(succeeded);
    await updateEndpoint(succeeded.root, succeeded.b.endpointId, (c) => ({ ...c, predecessorEndpointId: succeeded.a.endpointId }));
    expect((await thread(succeeded, b.threadId))[b.messageId!]).toEqual({ state: "unknown", reason: "recipient endpoint retired or succeeded" });
  });

  it("R8: a receipt that is pending, does not match, or is gone reads unknown", async () => {
    const f = await fixture();
    const sent = await send(f);
    await poll(f);
    const paths = await resolveInitializedBusPaths(f.root);
    const folded = await foldBusThread(f.root, sent.threadId);
    const path = receiptPath(paths, f.b.endpointId, folded.messages[0]!.idempotencyKeyHash);
    const original = await readFile(path, "utf-8");
    await writeFile(path, JSON.stringify({ ...JSON.parse(original), state: "pending" }));
    expect((await thread(f, sent.threadId))[sent.messageId!]).toEqual({ state: "unknown", reason: "delivery not final" });
    await writeFile(path, JSON.stringify({ ...JSON.parse(original), mailboxSeq: 999 + 1, messageId: randomUUID() }));
    expect((await thread(f, sent.threadId))[sent.messageId!]).toEqual({ state: "unknown", reason: "receipt does not match the message" });
    await rm(path);
    expect((await thread(f, sent.threadId))[sent.messageId!]).toEqual({ state: "unknown", reason: "no receipt" });
  });

  it("R9: reading delivery writes nothing under .story/bus", async () => {
    const f = await fixture();
    const sent = await send(f);
    await poll(f);
    const busRoot = join(f.root, ".story", "bus");
    const snap = async () => {
      const out: Record<string, string> = {};
      for (const e of await readdir(busRoot, { recursive: true, withFileTypes: true })) {
        if (e.isFile()) { const p = join(e.parentPath, e.name); out[relative(busRoot, p)] = await readFile(p, "utf-8"); }
      }
      return out;
    };
    const before = await snap();
    await thread(f, sent.threadId);
    await sendDelivery(f.root, sent);
    expect(await snap()).toEqual(before);
  });

  it("R10: parked comes only from the parked send result; a parked receipt for a published message reads unknown", async () => {
    const f = await fixture();
    expect(await sendDelivery(f.root, { threadId: randomUUID(), messageId: null, parked: true })).toEqual({ state: "parked" });
    const sent = await sendBusMessage(f.root, input(f));
    const folded = await foldBusThread(f.root, sent.threadId);
    const paths = await resolveInitializedBusPaths(f.root);
    const index = deliveryIndex([f.a, f.b]);
    const parkedReader = async () => ({ ...(await readReceipt(paths, f.b.endpointId, folded.messages[0]!.idempotencyKeyHash))!, outcome: "parked" as const });
    expect(await deliveryOf(paths, folded, folded.messages[0]!, index, parkedReader))
      .toEqual({ state: "unknown", reason: DELIVERY_TEXT.parkedReceipt });
  });

  it("R10b: a schema-valid parked receipt on disk, through the real reader, cannot override the published message", async () => {
    const f = await fixture();
    const sent = await send(f);
    const paths = await resolveInitializedBusPaths(f.root);
    const folded = await foldBusThread(f.root, sent.threadId);
    const path = receiptPath(paths, f.b.endpointId, folded.messages[0]!.idempotencyKeyHash);
    const { messageId: _m, mailboxSeq: _s, ...rest } = JSON.parse(await readFile(path, "utf-8")) as Record<string, unknown>;
    await writeFile(path, JSON.stringify({ ...rest, outcome: "parked", stateEntryHash: "a".repeat(64), threadId: randomUUID(), toEndpoint: randomUUID() }));
    expect((await readReceipt(paths, f.b.endpointId, folded.messages[0]!.idempotencyKeyHash))?.outcome).toBe("parked");
    expect((await thread(f, sent.threadId))[sent.messageId!]).toEqual({ state: "unknown", reason: DELIVERY_TEXT.parkedReceipt });
  });

  it("R3b: an ack recorded by an endpoint other than the recipient is not the recipient's ack", async () => {
    const f = await fixture();
    const sent = await sendBusMessage(f.root, input(f));
    const real = await foldBusThread(f.root, sent.threadId);
    const message = real.messages[0]!;
    const acknowledgments = new Map([[message.messageId, { messageId: message.messageId, byEndpoint: f.b.endpointId, disposition: "accepted" as const }]]);
    const paths = await resolveInitializedBusPaths(f.root);
    const d = await deliveryOf(paths, { ...real, acknowledgments }, message, deliveryIndex([f.a, f.b]));
    expect(d.state).toBe("queued");
  });

  it("R11: 200 messages build the endpoint index once and read at most the cap of receipts", async () => {
    const f = await fixture();
    const sent = await sendBusMessage(f.root, input(f));
    const real = await foldBusThread(f.root, sent.threadId);
    const template = real.messages[0]!;
    const messages = Array.from({ length: 200 }, () => ({ ...template, messageId: randomUUID() }));
    let lists = 0;
    let reads = 0;
    const out = await threadDelivery(f.root, { ...real, messages }, {
      listEndpoints: async () => { lists++; return { endpoints: [f.a, f.b] }; },
      readReceipt: async () => { reads++; return null; },
    });
    expect(lists).toBe(1);
    expect(reads).toBe(DELIVERY_EVALUATION_CAP);
    expect(out[messages[0]!.messageId]).toEqual({ state: "unknown", reason: DELIVERY_TEXT.notEvaluated });
    expect(out[messages[199]!.messageId]).toEqual({ state: "unknown", reason: "no receipt" });
  });

  it("N1 (cursor contract, not receipt): a poll that could not read thread A skips it, B moves the cursor past A, and A then reads polled", async () => {
    const f = await fixture();
    const a = await send(f);
    const b = await send(f);
    const aDir = join(f.root, ".story", "bus", "threads", a.threadId);
    await chmod(aDir, 0o000);
    try {
      const got = await poll(f);
      expect(got.messages.map((m) => m.message.messageId)).toEqual([b.messageId]);
    } finally {
      await chmod(aDir, 0o700);
    }
    // A was never surfaced, yet the cursor is past its mailbox position: polled is the documented cursor contract.
    expect((await thread(f, a.threadId))[a.messageId!]!.state).toBe("polled");
  });

  it("R13: MCP bus_send and bus_thread_get carry the same delivery", async () => {
    const f = await fixture();
    type H = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;
    const tools = new Map<string, H>();
    registerBusTools({ registerTool: (name: string, _s: unknown, h: H) => { tools.set(name, h); } } as never, f.root);
    const data = (out: { content: { text: string }[] }) => (JSON.parse(out.content[0]!.text) as { data: Record<string, unknown> }).data;
    const sent = data(await tools.get("storybloq_bus_send")!({ ...input(f) }));
    expect(sent["delivery"]).toMatchObject({ state: "queued" });
    await poll(f);
    const got = data(await tools.get("storybloq_bus_thread_get")!({ endpointId: f.b.endpointId, clientTaskId: f.bTaskId, threadId: sent["threadId"] }));
    expect(got["delivery"]).toEqual({ [sent["messageId"] as string]: expect.objectContaining({ state: "polled" }) });
  });

  it("R12: the CLI says what each state means, and no output says received or delivered", async () => {
    const f = await fixture();
    const args = ["bus", "send", "--endpoint", f.b.endpointId, "--task-id", f.bTaskId, "--thread-kind", "question", "--kind", "question",
      "--severity", "info", "--body", "cli", "--idempotency-key", randomUUID(), "--ci-run", "ci-1447-cli"];
    const md = await runBusCli(f.root, [...args, "--format", "md"]);
    expect(md.stdout).toContain(`Delivery: ${DELIVERY_TEXT.queued}.`);
    const threadId = /thread ([0-9a-f-]{36})/.exec(md.stdout)![1]! as ThreadId;
    await poll(f);
    const show = await runBusCli(f.root, ["bus", "thread", "show", threadId, "--endpoint", f.b.endpointId, "--task-id", f.bTaskId, "--format", "md"]);
    expect(show.stdout).toMatch(new RegExp(`Delivery [0-9a-f-]{36}: ${DELIVERY_TEXT.polled.replace(/[()]/g, "\\$&")}`));
    const json = await runBusCli(f.root, ["bus", "thread", "show", threadId, "--endpoint", f.b.endpointId, "--task-id", f.bTaskId, "--format", "json"]);
    expect(Object.values(JSON.parse(json.stdout).data.delivery)).toEqual([expect.objectContaining({ state: "polled" })]);
    const texts = [
      md.stdout, show.stdout,
      ...["queued", "polled", "parked"].map((s) => deliveryText({ state: s } as never)),
      deliveryText({ state: "acked", disposition: "accepted" }), deliveryText({ state: "unknown", reason: "x" }), DELIVERY_TEXT.notEvaluated,
    ];
    for (const t of texts) expect(t).not.toMatch(/received|delivered/i);
  });
});
