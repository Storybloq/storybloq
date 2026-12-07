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
