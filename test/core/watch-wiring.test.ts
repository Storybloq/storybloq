/**
 * ISS-1434 commit D1: the watch view's core wiring, through the real loader,
 * the real coordination path and real git repositories in temp folders.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { initProject } from "../../src/core/init.js";
import { writeArrangementUnlocked } from "../../src/core/arrangement-loader.js";
import { coordinateDuet } from "../../src/core/duet-coordination.js";
import type { DuetOperation } from "../../src/models/duet.js";
import { parseActivityWindow } from "../../src/core/activity.js";
import { mergeWatch, watchBoard, WATCH_NOT_SHOWN } from "../../src/core/watch.js";
import { git } from "../helpers/git-fixture.js";

vi.setConfig({ testTimeout: 60_000 });

const id = "a-0123456789abcdef";
const pen = { client: "codex" as const, id: "pen-task" };
const worker = { client: "codex" as const, id: "worker-task" };
let root: string;

beforeEach(async () => {
  vi.stubEnv("STORYBLOQ_CLIENT", "codex");
  vi.stubEnv("CODEX_THREAD_ID", "");
  root = await mkdtemp(join(tmpdir(), "watch-wiring-"));
  await initProject(root, { name: "watch" });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

const wide = () => parseActivityWindow("2026-01-01T00:00:00Z", undefined, new Date(Date.now() + 60_000));
const LIMITS = { maxScan: 20_000, maxEvents: 200_000, rows: 500, observations: 100 };

async function tree(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string) => {
    for (const e of await readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(`${p.slice(dir.length)} ${(await stat(p)).mtimeMs} ${createHash("sha256").update(await readFile(p)).digest("hex")}`);
    }
  };
  await walk(dir);
  return out.sort();
}

async function ticketFile(): Promise<{ name: string; body: Record<string, unknown> }> {
  const dir = join(root, ".story", "tickets");
  await writeFile(join(dir, "T-001.json"), JSON.stringify({
    id: "T-001", title: "One", description: "", type: "task", status: "open", phase: null, order: 10,
    createdDate: "2026-12-06", completedDate: null, blockedBy: [], parentTicket: null,
  }, null, 2));
  return { name: "T-001.json", body: JSON.parse(await readFile(join(dir, "T-001.json"), "utf-8")) };
}

describe("watch wiring (D1)", () => {
  it("W1: refs are node:<stored id> with the display id beside them; two tickets sharing a display id stay two refs", async () => {
    const { body } = await ticketFile();
    await writeFile(join(root, ".story", "tickets", "t-zzzzzzzzzzzzzzzz.json"), JSON.stringify({ ...body, id: "t-zzzzzzzzzzzzzzzz", displayId: "T-001", title: "Twin" }, null, 2));
    const b = await watchBoard("this", root, wide(), LIMITS);
    const rows = b.scan.rows.filter((r) => r.kind === "ticket");
    expect(rows.map((r) => r.ref).sort()).toEqual(["this:T-001", "this:t-zzzzzzzzzzzzzzzz"]);
    expect(rows.map((r) => r.displayId)).toEqual(["T-001", "T-001"]);
  });

  it("W2: read-only: the board's files are byte-identical, with unchanged times, after a watch", async () => {
    await ticketFile();
    git(root, ["init", "-q", "-b", "main"]);
    git(root, ["config", "user.email", "t@example.com"]);
    git(root, ["config", "user.name", "T"]);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "T-001 start"]);
    const before = await tree(root);
    await watchBoard("this", root, wide(), LIMITS);
    expect(await tree(root)).toEqual(before);
  });

  it("W3: lists the silent party through the wiring, and a cut scan is reported, never a silent complete", async () => {
    await writeArrangementUnlocked({
      id, lifecycle: "active", bounds: ["ISS-1434"],
      parties: [{ role: "pen", client: pen.client, identityAnchor: pen.id }, { role: "worker", client: worker.client, identityAnchor: worker.id }],
      gates: [{ name: "plan-review", ackRole: "pen" }], unreachability: { onIrreversibleWork: "hold", onReversibleWork: "proceed" },
      createdDate: "2026-09-10", updatedAt: "2026-09-10T00:00:00.000Z",
    } as any, root);
    const st = { session: randomUUID(), revision: 0 };
    const op = async (body: Record<string, unknown>) => {
      const r = await coordinateDuet(root, { id, clientTaskId: pen.id, expectedSessionId: st.session, expectedRevision: st.revision, ...body } as DuetOperation) as any;
      st.revision = r.state.revision;
      return r;
    };
    const started = await op({ action: "start", expectedSessionId: null, mode: "native-return", newSessionId: st.session });
    await op({ action: "receipt", receipt: { id: "hello", nonce: started.state.nonce, direction: "worker-to-manager", source: worker, destination: pen, mode: "native-return", senderTool: "sender", collectionTool: null, observedAt: new Date().toISOString() } });
    await op({ action: "assign", assignment: { id: "work-1", scope: "Scope", allowedActions: ["read"], acceptance: ["A1"], nextGate: "pen review" } });
    await new Promise((r) => setTimeout(r, 5));
    const w = parseActivityWindow(new Date().toISOString(), undefined, new Date(Date.now() + 60_000));
    const full = await watchBoard("this", root, w, LIMITS);
    expect(full.scan.state).toBe("complete");
    expect(full.seats.find((s) => s.role === "worker")).toMatchObject({ identity: "codex:worker-task", state: "silent", arrangementRef: `this:${id}` });
    const merged = mergeWatch([full], w, LIMITS);
    expect(merged.seats.filter((s) => s.state === "silent").map((s) => s.identity)).toEqual(["codex:worker-task"]);
    expect(merged.notShown).toBe(WATCH_NOT_SHOWN);
    // The seat read shares the scan's event budget: too few events left to read the seats leaves them unknown, never silent.
    const tight = await watchBoard("this", root, w, { ...LIMITS, maxEvents: 3 });
    expect(tight.seats.find((s) => s.role === "worker")).toMatchObject({ state: "unknown", reason: "scan partial" });
    // A scan limit of one record: the scan says partial and no seat claims silence.
    await ticketFile();
    const cut = await watchBoard("this", root, w, { ...LIMITS, maxScan: 1 });
    expect(cut.scan.state).toBe("partial");
    expect(cut.seats.every((s) => s.state !== "silent")).toBe(true);
    expect(mergeWatch([cut], w, LIMITS).activity.scans).toEqual([expect.objectContaining({ node: "this", state: "partial" })]);
  });

  it("W4: the remote URL read fails soft: local branch only, an unreadable remote, and a readable one; receipt rows stand throughout", async () => {
    const cfgPath = join(root, ".story", "config.json");
    const cfg = JSON.parse(await readFile(cfgPath, "utf-8"));
    await writeFile(cfgPath, JSON.stringify({ ...cfg, gitState: { ...(cfg.gitState ?? {}), defaultBranch: "main" } }, null, 2));
    git(root, ["init", "-q", "-b", "main"]);
    git(root, ["config", "user.email", "t@example.com"]);
    git(root, ["config", "user.name", "T"]);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", "T-001 start"]);
    const sha = git(root, ["rev-parse", "HEAD"]);
    const { body } = await ticketFile();
    const landing = { sha: "a".repeat(40), remote: "origin", remoteUrl: "git@github.com:x/y.git", branch: "main", priorTip: sha, landedAt: new Date().toISOString(), steps: [{ step: "push", outcome: "passed" }, { step: "verify", outcome: "passed" }] };
    await writeFile(join(root, ".story", "tickets", "T-001.json"), JSON.stringify({ ...body, landings: [landing] }, null, 2));
    const local = await watchBoard("this", root, wide(), LIMITS);
    expect(local.landings.graph).toEqual({ status: "unknown", reason: "no remote-tracking default branch (local branch only)" });
    expect(local.landings.rows.map((r) => [r.source, r.items[0]?.ref])).toEqual([["receipt", "this:T-001"]]);
    git(root, ["update-ref", "refs/remotes/origin/main", sha]);
    const noUrl = await watchBoard("this", root, wide(), LIMITS);
    expect(noUrl.landings.graph).toEqual({ status: "unknown", reason: "remote URL unreadable: git remote get-url failed" });
    expect(noUrl.landings.rows.map((r) => r.source)).toEqual(["receipt"]);
    git(root, ["remote", "add", "origin", "https://example.invalid/x/y.git"]);
    const ok = await watchBoard("this", root, wide(), LIMITS);
    expect(ok.landings.graph).toEqual({ status: "complete", label: "commits reachable from origin/main committed in the window" });
    expect(ok.landings.rows.find((r) => r.source === "graph")).toMatchObject({ key: { repoIdentity: "example.invalid/x/y", sha }, items: [{ ref: "this:T-001", displayId: "T-001" }] });
    expect(ok.landings.rows.some((r) => r.source === "receipt")).toBe(true);
  });

  async function silentFixture() {
    await writeArrangementUnlocked({
      id, lifecycle: "active", bounds: ["ISS-1434"],
      parties: [{ role: "pen", client: pen.client, identityAnchor: pen.id }, { role: "worker", client: worker.client, identityAnchor: worker.id }],
      gates: [{ name: "plan-review", ackRole: "pen" }], unreachability: { onIrreversibleWork: "hold", onReversibleWork: "proceed" },
      createdDate: "2026-09-10", updatedAt: "2026-09-10T00:00:00.000Z",
    } as any, root);
    const st = { session: randomUUID(), revision: 0 };
    const op = async (body: Record<string, unknown>) => {
      const r = await coordinateDuet(root, { id, clientTaskId: pen.id, expectedSessionId: st.session, expectedRevision: st.revision, ...body } as DuetOperation) as any;
      st.revision = r.state.revision;
      return r;
    };
    const started = await op({ action: "start", expectedSessionId: null, mode: "native-return", newSessionId: st.session });
    await op({ action: "receipt", receipt: { id: "hello", nonce: started.state.nonce, direction: "worker-to-manager", source: worker, destination: pen, mode: "native-return", senderTool: "sender", collectionTool: null, observedAt: new Date().toISOString() } });
    await op({ action: "assign", assignment: { id: "work-1", scope: "Scope", allowedActions: ["read"], acceptance: ["A1"], nextGate: "pen review" } });
    await new Promise((r) => setTimeout(r, 5));
    return parseActivityWindow(new Date().toISOString(), undefined, new Date(Date.now() + 60_000));
  }

  it("Q1: a record the loader could not read makes the board partial, visibly, with counts at least and no silent seat", async () => {
    const w = await silentFixture();
    expect((await watchBoard("this", root, w, LIMITS)).completeness).toEqual({ state: "complete", reasons: [], counts: "whole" });
    await writeFile(join(root, ".story", "tickets", "T-009.json"), "{ not json");
    const b = await watchBoard("this", root, w, LIMITS);
    expect(b.completeness.state).toBe("partial");
    expect(b.completeness.counts).toBe("at least");
    expect(b.completeness.reasons.some((r) => r.startsWith("record not loaded:") && r.includes("T-009"))).toBe(true);
    expect(b.scan.state).toBe("partial");
    expect(b.seats.find((x) => x.role === "worker")).toMatchObject({ state: "unknown", reason: "scan partial" });
    const m = mergeWatch([b], w, LIMITS);
    expect(m.completeness).toEqual([expect.objectContaining({ node: "this", state: "partial", counts: "at least" })]);
    expect(m.activity.scans[0]).toMatchObject({ state: "partial" });
  });

  async function repoWithOrigin(subject: string) {
    const cfgPath = join(root, ".story", "config.json");
    const cfg = JSON.parse(await readFile(cfgPath, "utf-8"));
    await writeFile(cfgPath, JSON.stringify({ ...cfg, gitState: { ...(cfg.gitState ?? {}), defaultBranch: "main" } }, null, 2));
    git(root, ["init", "-q", "-b", "main"]);
    git(root, ["config", "user.email", "t@example.com"]);
    git(root, ["config", "user.name", "T"]);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", subject]);
    const sha = git(root, ["rev-parse", "HEAD"]);
    git(root, ["update-ref", "refs/remotes/origin/main", sha]);
    git(root, ["remote", "add", "origin", "https://example.invalid/x/y.git"]);
    return sha;
  }

  it("Q2: a commit naming a display id two items share is credited to neither, with a diagnostic, whichever file loads first", async () => {
    for (const twin of ["t-0000000000000000", "t-zzzzzzzzzzzzzzzz"]) {
      await rm(root, { recursive: true, force: true });
      root = await mkdtemp(join(tmpdir(), "watch-wiring-"));
      await initProject(root, { name: "watch" });
      const { body } = await ticketFile();
      await writeFile(join(root, ".story", "tickets", `${twin}.json`), JSON.stringify({ ...body, id: twin, displayId: "T-001", title: "Twin" }, null, 2));
      const sha = await repoWithOrigin("T-001 fix");
      const b = await watchBoard("this", root, wide(), LIMITS);
      expect(b.landings.rows.find((r) => r.key.sha === sha), twin).toMatchObject({ source: "graph", items: [] });
      expect(b.warnings).toContain("display id T-001 names more than one item; a commit naming it is credited to none");
      // Both tickets still load and keep their own refs.
      expect(b.scan.rows.filter((r) => r.kind === "ticket").map((r) => r.ref).sort()).toEqual(["this:T-001", `this:${twin}`]);
    }
  });

  it("Q3: receipts are charged to the one event budget; a cut receipt read withholds graph rows and makes the board partial", async () => {
    const { body } = await ticketFile();
    const sha = await repoWithOrigin("T-001 start");
    const entry = (i: number) => ({ sha: i.toString(16).padStart(40, "0"), remote: "origin", remoteUrl: "https://example.invalid/x/y.git", branch: "main", priorTip: sha, landedAt: new Date().toISOString(), steps: [{ step: "push", outcome: "passed" }, { step: "verify", outcome: "passed" }] });
    await writeFile(join(root, ".story", "tickets", "T-001.json"), JSON.stringify({ ...body, landings: Array.from({ length: 500 }, (_, i) => entry(i + 1)) }, null, 2));
    const whole = await watchBoard("this", root, wide(), LIMITS);
    expect(whole.landings.rows.filter((r) => r.source === "receipt")).toHaveLength(500);
    expect(whole.landings.graph.status).toBe("complete");
    const cut = await watchBoard("this", root, wide(), { ...LIMITS, maxEvents: 50 });
    expect(cut.landings.rows.filter((r) => r.source === "receipt").length).toBeLessThanOrEqual(50);
    expect(cut.landings.rows.some((r) => r.source === "graph")).toBe(false);
    expect(cut.landings.graph).toEqual({ status: "unknown", reason: "board partial: graph rows withheld" });
    expect(cut.completeness).toMatchObject({ state: "partial", counts: "at least" });
    expect(cut.completeness.reasons).toContain("receipt read cut by the event budget");
  });

  it("T: one completeness per board: each source of incompleteness, one at a time, flips the scan state, the counts' basis, every seat and the graph together", async () => {
    const w = await silentFixture();
    const { body } = await ticketFile();
    const sha = await repoWithOrigin("T-001 start");
    const R = 5;
    const entry = (i: number) => ({ sha: i.toString(16).padStart(40, "0"), remote: "origin", remoteUrl: "https://example.invalid/x/y.git", branch: "main", priorTip: sha, landedAt: new Date().toISOString(), steps: [{ step: "push", outcome: "passed" }, { step: "verify", outcome: "passed" }] });
    await writeFile(join(root, ".story", "tickets", "T-001.json"), JSON.stringify({ ...body, landings: Array.from({ length: R }, (_, i) => entry(i + 1)) }, null, 2));
    const full = await watchBoard("this", root, w, LIMITS);
    // Premise: whole, the worker silent, the graph read.
    expect(full.completeness).toEqual({ state: "complete", reasons: [], counts: "whole" });
    expect(full.seats.find((x) => x.role === "worker")!.state).toBe("silent");
    expect(full.landings.graph.status).toBe("complete");
    const used = LIMITS.maxEvents - full.scan.eventsLeft;
    const seatsCost = 4; // two parties, one receipt, one assignment
    const scanCost = used - seatsCost - R;
    const partialEverywhere = (b: Awaited<ReturnType<typeof watchBoard>>, reason: (r: string) => boolean, label: string) => {
      expect(b.completeness.state, label).toBe("partial");
      expect(b.completeness.counts, label).toBe("at least");
      expect(b.completeness.reasons.some(reason), `${label}: ${JSON.stringify(b.completeness.reasons)}`).toBe(true);
      expect(b.scan.state, label).toBe("partial");
      expect(b.seats.length, label).toBeGreaterThan(0);
      for (const x of b.seats) { expect(x, label).toMatchObject({ state: "unknown", reason: "scan partial" }); expect(x.evidence, label).toBeUndefined(); }
      expect(b.landings.graph, label).toEqual({ status: "unknown", reason: "board partial: graph rows withheld" });
      expect(b.landings.rows.some((r) => r.source === "graph"), label).toBe(false);
      const m = mergeWatch([b], w, LIMITS);
      expect(m.completeness[0], label).toMatchObject({ state: "partial", counts: "at least" });
      expect(m.activity.scans[0], label).toMatchObject({ state: "partial" });
    };
    // Seat read cut: enough for the scan, not for the seats.
    partialEverywhere(await watchBoard("this", root, w, { ...LIMITS, maxEvents: scanCost + 2 }), (r) => r === "seat read cut by the event budget", "seat read");
    // Receipt read cut: the seats complete, the receipts do not (Codex's T1 row).
    partialEverywhere(await watchBoard("this", root, w, { ...LIMITS, maxEvents: scanCost + seatsCost + 2 }), (r) => r === "receipt read cut by the event budget", "receipt read");
    // Record limit only (T2).
    partialEverywhere(await watchBoard("this", root, w, { ...LIMITS, maxScan: 1 }), (r) => r === "record limit reached (maxScan 1)", "record limit");
    // Loaders, one at a time, each undone before the next.
    const cases: [string, string, (r: string) => boolean][] = [
      [join(root, ".story", "tickets", "T-009.json"), "record", (r) => r.startsWith("record not loaded:")],
      [join(root, ".story", "rulings", "r-0000000000000000.json"), "ruling", (r) => r.startsWith("ruling not loaded:") || r.startsWith("rulings:")],
      [join(root, ".story", "arrangements", "a-0000000000000000.json"), "arrangement", (r) => r.startsWith("arrangement not loaded:")],
    ];
    for (const [file, label, reason] of cases) {
      await mkdir(join(file, ".."), { recursive: true });
      await writeFile(file, "{ not json");
      partialEverywhere(await watchBoard("this", root, w, LIMITS), reason, label);
      await rm(file);
      expect((await watchBoard("this", root, w, LIMITS)).completeness.state, `${label} undone`).toBe("complete");
    }
  });
});
