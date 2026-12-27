/**
 * ISS-1427 C1: a board write that leaves its file uncommitted names the commit
 * option in the reply, once per MCP server and repository. It reads only the
 * states the report already holds, so it adds no git call.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureTools, cleanupTempDirs, git, gitLines, isolateGit, makeFederation, makeProjectRepo, tempDir } from "./board-git-fixtures.js";
import { initProject } from "../../src/core/init.js";
import { BOARD_GIT_TEXT } from "../../src/core/board-git-state.js";

let restoreGit: () => void;
beforeEach(() => { restoreGit = isolateGit(); });
afterEach(() => { restoreGit(); cleanupTempDirs(); });

const HINT = BOARD_GIT_TEXT.commitHint;
const ISSUE = { title: "Board state", severity: "low", impact: "none" };
const hinted = (text: string) => gitLines(text).includes(HINT);

describe("ISS-1427 C1: the write reply names the commit option", () => {
  it("names the option, the exact scope, local-only and the pen seat", () => {
    expect(HINT).toContain("commit: true (CLI --commit)");
    expect(HINT).toContain("exactly this call's file(s)");
    expect(HINT).toContain("never pushes");
    expect(HINT).toContain("(pen seat)");
  });

  it("an untracked write carries it; the next uncommitted write on the same server does not", async () => {
    const { root } = await makeProjectRepo();
    const tools = captureTools(root);
    const first = await tools.call("storybloq_issue_create", ISSUE);
    expect(gitLines(first.text)).toEqual(["Git: .story/issues/ISS-001.json untracked", HINT]);
    const second = await tools.call("storybloq_issue_create", { ...ISSUE, title: "two" });
    expect(hinted(second.text)).toBe(false);
  });

  it("a modified write carries it", async () => {
    const { root } = await makeProjectRepo();
    await captureTools(root).call("storybloq_issue_create", { ...ISSUE, commit: true });
    const reply = await captureTools(root).call("storybloq_issue_update", { id: "ISS-001", impact: "changed" });
    expect(gitLines(reply.text)).toEqual(["Git: .story/issues/ISS-001.json modified", HINT]);
  });

  it("a write to a file that is only marked for adding (git add -N) carries it (ISS-1560)", async () => {
    const { root } = await makeProjectRepo();
    await captureTools(root).call("storybloq_issue_create", ISSUE);
    git(root, "add", "-N", ".story/issues/ISS-001.json");
    const reply = await captureTools(root).call("storybloq_issue_update", { id: "ISS-001", impact: "changed" });
    expect(gitLines(reply.text)).toEqual(["Git: .story/issues/ISS-001.json marked for adding", HINT]);
  });

  it.each([
    ["marked for adding again", true, "staged deletion, marked for adding"],
    ["without an entry", false, "staged deletion, untracked"],
  ])("a write to a file that HEAD holds and the index does not (%s) does not carry it, because the option refuses it (ISS-1560)", async (_, mark, state) => {
    const { root } = await makeProjectRepo();
    const path = ".story/issues/ISS-001.json";
    const tools = captureTools(root);
    await tools.call("storybloq_issue_create", { ...ISSUE, commit: true });
    git(root, "rm", "-q", "--cached", path);
    if (mark) git(root, "add", "-N", path);
    const reply = await tools.call("storybloq_issue_update", { id: "ISS-001", impact: "changed" });
    expect(gitLines(reply.text)).toEqual([`Git: ${path} ${state}`]);
    const asked = await tools.call("storybloq_issue_update", { id: "ISS-001", impact: "changed again", commit: true });
    expect(gitLines(asked.text)).toEqual([`Git: ${path} ${state}`, `Git: commit skipped (${path} already staged by another change)`]);
  });

  it("commit: true never carries it, and does not use up the once", async () => {
    const { root } = await makeProjectRepo();
    const tools = captureTools(root);
    const committed = await tools.call("storybloq_issue_create", { ...ISSUE, commit: true });
    expect(hinted(committed.text)).toBe(false);
    expect(hinted((await tools.call("storybloq_issue_create", { ...ISSUE, title: "two" })).text)).toBe(true);
  });

  it("an ignored file never carries it, and does not use up the once", async () => {
    const { root } = await makeProjectRepo();
    writeFileSync(join(root, ".gitignore"), ".story/issues/\n");
    git(root, "add", ".gitignore");
    git(root, "commit", "-q", "-m", "ignore issues");
    const tools = captureTools(root);
    const ignored = await tools.call("storybloq_issue_create", ISSUE);
    expect(gitLines(ignored.text)).toEqual(["Git: .story/issues/ISS-001.json ignored"]);
    expect(hinted((await tools.call("storybloq_note_create", { content: "n" })).text)).toBe(true);
  });

  it("outside a repository it never appears", async () => {
    const root = tempDir("nogit");
    await initProject(root, { name: "fixture" });
    const reply = await captureTools(root).call("storybloq_issue_create", ISSUE);
    expect(hinted(reply.text)).toBe(false);
  });

  it("the once is per repository: a write into another repository on the same server carries it again", async () => {
    const { orch } = await makeFederation({ initNode: false });
    const tools = captureTools(orch);
    expect(hinted((await tools.call("storybloq_note_create", { content: "a" })).text)).toBe(true);
    expect(hinted((await tools.call("storybloq_node_init", { node: "api" })).text)).toBe(true);
    expect(hinted((await tools.call("storybloq_note_create", { content: "b" })).text)).toBe(false);
  });

  it("snapshot (never commits) never carries it", async () => {
    const { root } = await makeProjectRepo();
    // Lift the .story/.gitignore entry so the snapshot file reads untracked and the exclusion is what keeps the hint off.
    writeFileSync(join(root, ".story", ".gitignore"), "");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "unignore snapshots");
    const reply = await captureTools(root).call("storybloq_snapshot", {});
    expect(gitLines(reply.text)[0]).toMatch(/^Git: \.story\/snapshots\/\S+\.json untracked$/);
    expect(hinted(reply.text)).toBe(false);
  });
});

describe("ISS-1427 C4: a committed write names land when the branch is ahead of its upstream", () => {
  const LAND = (n: number) => BOARD_GIT_TEXT.landHint(n);
  const landed = (text: string) => gitLines(text).filter((l) => l.includes("storybloq land"));
  function withUpstream(root: string): void {
    const remote = tempDir("remote");
    git(remote, "init", "-q", "--bare");
    git(root, "remote", "add", "origin", remote);
    git(root, "push", "-q", "-u", "origin", "HEAD");
  }

  it("names the count and land after the commit line; once per server and repository", async () => {
    const { root } = await makeProjectRepo();
    withUpstream(root);
    const tools = captureTools(root);
    const first = await tools.call("storybloq_issue_create", { ...ISSUE, commit: true });
    const lines = gitLines(first.text);
    expect(lines.at(-1)).toBe(LAND(1));
    expect(lines.at(-2)).toMatch(/^Git: committed [0-9a-f]{40}/);
    expect(LAND(2)).toContain("2 local commits");
    expect(landed((await tools.call("storybloq_issue_create", { ...ISSUE, title: "two", commit: true })).text)).toEqual([]);
  });

  it("the C1 hint does not use up the land cue", async () => {
    const { root } = await makeProjectRepo();
    withUpstream(root);
    const tools = captureTools(root);
    expect(hinted((await tools.call("storybloq_issue_create", ISSUE)).text)).toBe(true);
    expect(landed((await tools.call("storybloq_note_create", { content: "n", commit: true })).text)).toEqual([LAND(1)]);
  });

  it("no upstream: no cue", async () => {
    const { root } = await makeProjectRepo();
    const reply = await captureTools(root).call("storybloq_issue_create", { ...ISSUE, commit: true });
    expect(gitLines(reply.text).some((l) => l.startsWith("Git: committed "))).toBe(true);
    expect(landed(reply.text)).toEqual([]);
  });

  it("an uncommitted write and a commit that commits nothing get no cue, even when ahead", async () => {
    const { root } = await makeProjectRepo();
    withUpstream(root);
    await captureTools(root).call("storybloq_issue_create", { ...ISSUE, commit: true });
    await captureTools(root).call("storybloq_issue_update", { id: "ISS-001", impact: "none", commit: true });
    expect(landed((await captureTools(root).call("storybloq_issue_update", { id: "ISS-001", impact: "changed" })).text)).toEqual([]);
    // Commit the restore, so the next identical rewrite has nothing to commit.
    const restore = await captureTools(root).call("storybloq_issue_update", { id: "ISS-001", impact: "none", commit: true });
    const fresh = await captureTools(root).call("storybloq_issue_update", { id: "ISS-001", impact: "none", commit: true });
    expect(gitLines(fresh.text)).toContain("Git: commit skipped (nothing to commit)");
    expect(landed(fresh.text)).toEqual([]);
    expect(restore.isError).toBe(false);
  });
});
