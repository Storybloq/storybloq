/**
 * ISS-1427 C2: while a pair is active, status and recap name the watch view in
 * Markdown, with a --since the watch parser accepts verbatim. JSON is unchanged.
 */
import { describe, it, expect, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handleStatus } from "../../../src/cli/commands/status.js";
import { handleRecap, recapWatchSince } from "../../../src/cli/commands/recap.js";
import { watchCue, WATCH_CUE_DEFAULT_SINCE } from "../../../src/core/output-formatter.js";
import { parseActivityWindow } from "../../../src/core/activity.js";
import { makeState, makeTicket, makeRoadmap, makePhase } from "../../core/test-factories.js";
import type { CommandContext } from "../../../src/cli/run.js";

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "sb-watch-cue-"));
  roots.push(root);
  return root;
}
function writeArrangement(root: string, lifecycle: string): void {
  mkdirSync(join(root, ".story", "arrangements"), { recursive: true });
  const id = "a-0123456789abcdef";
  writeFileSync(join(root, ".story", "arrangements", `${id}.json`), JSON.stringify({
    id, lifecycle, bounds: ["T-001"],
    parties: [{ role: "pen", client: "claude", identityAnchor: "pen-session" }, { role: "worker", client: "claude", identityAnchor: "worker-session" }],
    gates: [], unreachability: { onIrreversibleWork: "hold" }, createdDate: "2026-08-27",
  }));
}
function ctxAt(root: string, format: "md" | "json"): CommandContext {
  return {
    state: makeState({ tickets: [makeTicket({ id: "T-001", phase: "p1" })], roadmap: makeRoadmap([makePhase({ id: "p1" })]) }),
    warnings: [], root, handoversDir: join(root, ".story", "handovers"), format,
  } as never;
}
/** The --since argument exactly as printed. */
const printedSince = (out: string) => /storybloq watch --since (\S+) shows/.exec(out)?.[1];
const CUE_PREFIX = "Paired session active: storybloq watch";

describe("ISS-1427 C2: status", () => {
  it("an active arrangement: the Markdown names watch with a since the parser takes verbatim", async () => {
    const root = tempRoot();
    writeArrangement(root, "active");
    const out = (await handleStatus(ctxAt(root, "md"))).output;
    expect(out).toContain(watchCue(WATCH_CUE_DEFAULT_SINCE));
    const since = printedSince(out)!;
    expect(() => parseActivityWindow(since, undefined, new Date())).not.toThrow();
    expect(out.split(CUE_PREFIX)).toHaveLength(2);
  });
  it("suspended or closed only: no cue", async () => {
    for (const lifecycle of ["suspended", "closed"]) {
      const root = tempRoot();
      writeArrangement(root, lifecycle);
      expect((await handleStatus(ctxAt(root, "md"))).output).not.toContain(CUE_PREFIX);
    }
  });
  it("JSON carries no cue", async () => {
    const root = tempRoot();
    writeArrangement(root, "active");
    expect((await handleStatus(ctxAt(root, "json"))).output).not.toContain(CUE_PREFIX);
  });
});

describe("ISS-1427 C2: recap", () => {
  it("an active arrangement, no snapshot: the default since, accepted verbatim", async () => {
    const root = tempRoot();
    writeArrangement(root, "active");
    const out = (await handleRecap(ctxAt(root, "md"))).output;
    expect(out).toContain(watchCue(WATCH_CUE_DEFAULT_SINCE));
    expect(() => parseActivityWindow(printedSince(out)!, undefined, new Date())).not.toThrow();
  });
  it("no active arrangement, or JSON: no cue", async () => {
    const root = tempRoot();
    writeArrangement(root, "suspended");
    expect((await handleRecap(ctxAt(root, "md"))).output).not.toContain(CUE_PREFIX);
    const active = tempRoot();
    writeArrangement(active, "active");
    expect((await handleRecap(ctxAt(active, "json"))).output).not.toContain(CUE_PREFIX);
  });
  it("the snapshot's time is the since when the parser takes it; a future or malformed one falls back", () => {
    const root = tempRoot();
    writeArrangement(root, "active");
    const now = new Date("2026-12-07T12:00:00.000Z");
    expect(recapWatchSince(root, "2026-12-07T08:00:00.000Z", now)).toBe("2026-12-07T08:00:00.000Z");
    expect(() => parseActivityWindow(recapWatchSince(root, "2026-12-07T08:00:00.000Z", now)!, undefined, now)).not.toThrow();
    expect(recapWatchSince(root, "2026-12-08T08:00:00.000Z", now)).toBe(WATCH_CUE_DEFAULT_SINCE);
    expect(recapWatchSince(root, "2026-12-07", now)).toBe(WATCH_CUE_DEFAULT_SINCE);
    expect(recapWatchSince(root, undefined, now)).toBe(WATCH_CUE_DEFAULT_SINCE);
    expect(recapWatchSince(tempRoot(), "2026-12-07T08:00:00.000Z", now)).toBeUndefined();
  });
});
