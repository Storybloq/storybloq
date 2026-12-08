/**
 * ISS-1509 B2, commit 3: under recipeOverrides.duplicatePolicy "refuse", a
 * create whose likely duplicate is open is refused (a conflict, nothing
 * written) unless forced; the unattended filers file anyway and record the
 * possible duplicates. Under advise nothing changes.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { E2ECliFixture } from "../helpers/e2e-cli.js";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { handleIssueAppend, handleIssueCreate, handleIssueUpdate } from "../../src/cli/commands/issue.js";
import { PRECHECK_CAP, precheckPossibleDuplicates, strippedTitle, type PrecheckProbe } from "../../src/core/issue-match.js";
import { appendRouteFor } from "../../src/core/duplicate-refusal.js";
import { appendContainerRefusal, appendNewEntryRefusal } from "../../src/core/append-eligibility.js";
import { shellArg } from "../../src/core/shell-arg.js";
import { handleValidate } from "../../src/cli/commands/validate.js";
import { issueCreateFingerprint } from "../../src/autonomous/pending-artifacts.js";
import { captureTools } from "../mcp/board-git-fixtures.js";
import { StageContext } from "../../src/autonomous/stages/types.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { toolSchema } from "../mcp/tool-schema-helpers.js";
// T-577 B: every child of the built CLI runs under this file's isolated fixture (its own HOME, CODEX_HOME,
// STORYBLOQ_GLOBAL_DIR and XDG config, git escape variables removed), so the CLI's housekeeping can never reach a
// real user directory.
let fx: E2ECliFixture;
beforeAll(async () => { fx = await E2ECliFixture.create(); });
afterAll(async () => { await fx.cleanup(); });

vi.setConfig({ testTimeout: 30_000 });
const dirs: string[] = [];
afterEach(async () => { for (const d of dirs) await rm(d, { recursive: true, force: true }); dirs.length = 0; });

async function board(policy?: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "iss1509b2r-"));
  dirs.push(dir);
  await initProject(dir, { name: "t" });
  if (policy !== undefined) await setPolicy(dir, policy);
  return dir;
}
async function setPolicy(dir: string, policy: string): Promise<void> {
  const p = join(dir, ".story", "config.json");
  const raw = JSON.parse(await readFile(p, "utf-8"));
  raw.recipeOverrides = { ...(raw.recipeOverrides ?? {}), duplicatePolicy: policy };
  await writeFile(p, JSON.stringify(raw, null, 2) + "\n");
}
const issueFiles = async (dir: string) => (await readdir(join(dir, ".story", "issues"))).filter((f) => f.endsWith(".json")).sort();
async function issues(dir: string): Promise<Record<string, any>[]> {
  const out = [];
  for (const f of await issueFiles(dir)) out.push(JSON.parse(await readFile(join(dir, ".story", "issues", f), "utf-8")));
  return out;
}
async function patch(dir: string, display: string, f: (r: Record<string, any>) => void): Promise<void> {
  for (const file of await issueFiles(dir)) {
    const p = join(dir, ".story", "issues", file);
    const r = JSON.parse(await readFile(p, "utf-8"));
    if ((r.displayId ?? r.id) === display) { f(r); await writeFile(p, JSON.stringify(r, null, 2) + "\n"); return; }
  }
  throw new Error(display);
}
const TITLE = "Ledger cache drops records after a partial write";
const IMPACT = "The ledger cache drops records when a partial write is interrupted.";
const mk = (title = TITLE, extra: Record<string, unknown> = {}) => ({ title, severity: "medium", impact: IMPACT, components: ["core"], relatedTickets: [], location: ["src/cache.ts:10"], ...extra });
const create = (dir: string, title = TITLE, extra: Record<string, unknown> = {}, internal?: { recordPossibleDuplicates: true }) =>
  handleIssueCreate(mk(title, extra) as never, "json", dir, internal);

describe("ISS-1509 B2: the refusal under refuse", () => {
  it("a qualifying open candidate refuses with a conflict, writes nothing, and names the routes", async () => {
    const dir = await board();
    await create(dir);
    await setPolicy(dir, "refuse");
    const before = await issueFiles(dir);
    const err = await create(dir).then(() => null, (e) => e);
    expect(err?.code).toBe("conflict");
    expect(err.message).toMatch(/^Possible duplicates are open, so nothing was written/);
    expect(err.message).toContain(`- ISS-001 (open) "${TITLE}"`);
    expect(err.message).toContain("storybloq issue append ISS-001 --stdin --location 'src/cache.ts'");
    expect(err.message).toMatch(/MCP: storybloq_issue_append \{"id":"ISS-001","finding":"The ledger cache drops records/);
    expect(err.message).toContain("--force-new (MCP: forceNew: true)");
    expect(err.message).not.toMatch(/\bis a duplicate\b/i);
    expect(await issueFiles(dir)).toEqual(before);
  });

  it("under advise the same create files, with the advisory after the lock", async () => {
    const dir = await board();
    await create(dir);
    const out = JSON.parse((await create(dir)).output);
    expect(out.data.id).toBe("ISS-002");
    expect(out.possibleDuplicates[0].displayId).toBe("ISS-001");
    expect((await issues(dir))[1]!.possibleDuplicates).toBeUndefined();
  });

  it("a resolved candidate does not refuse; S1: five resolved above one qualifying open still refuses", async () => {
    const dir = await board();
    await create(dir);
    await handleIssueUpdate("ISS-001", { status: "resolved", resolution: "done" } as never, "json", dir);
    await setPolicy(dir, "refuse");
    expect(JSON.parse((await create(dir)).output).data.id).toBe("ISS-002");
    for (let i = 0; i < 5; i++) await create(dir, TITLE, { forceNew: true });
    for (const id of ["ISS-002", "ISS-003", "ISS-004", "ISS-005", "ISS-006"]) await handleIssueUpdate(id, { status: "resolved", resolution: "done" } as never, "json", dir);
    await create(dir, TITLE, { forceNew: true });
    const err = await create(dir).then(() => null, (e) => e);
    expect(err?.code).toBe("conflict");
    expect(err.message).toContain("ISS-007 (open)");
  });

  it("rule (c): stripped-title overlap 0.44 is allowed and 0.45 refuses; tag-only agreement does not refuse", async () => {
    const words = (n: number, p: string) => Array.from({ length: n }, (_, k) => `${p}${String.fromCharCode(97 + (k % 26))}${String.fromCharCode(97 + Math.floor(k / 26))}x`);
    // 9 shared of 14 and 15 tokens: 9 / 20 = 0.45. 11 shared of 18 and 18: 11 / 25 = 0.44.
    const at = (shared: number, a: number, b: number) => {
      const s = words(shared, "sh");
      return { q: [...s, ...words(a - shared, "qa")].join(" "), c: [...s, ...words(b - shared, "ca")].join(" ") };
    };
    for (const [shared, a, b, refused] of [[9, 14, 15, true], [11, 18, 18, false]] as const) {
      const dir = await board();
      const { q, c } = at(shared, a, b);
      await handleIssueCreate({ ...mk(c), impact: q } as never, "json", dir);
      await setPolicy(dir, "refuse");
      const r = await handleIssueCreate({ ...mk(q), impact: q } as never, "json", dir).then(() => "created", (e) => e.code);
      expect(r).toBe(refused ? "conflict" : "created");
    }
    const dir = await board();
    await create(dir, "[review] [P1] [lens] cache");
    await setPolicy(dir, "refuse");
    expect(await create(dir, "[review] [P1] [lens] parser bounds overflow").then(() => "created", (e) => e.code)).toBe("created");
    expect(strippedTitle("[a] [b]  rest [c]")).toBe("rest [c]");
  });

  it("an addendum-only match does not refuse; an unusable query is never matched; a replay is never refused", async () => {
    const dir = await board();
    // The words agree only through the addendum: the issue's own title and impact differ.
    await handleIssueCreate({ ...mk("Parser bounds overflow on empty input"), impact: "Parser overflow on empty buffers." } as never, "json", dir);
    await handleIssueAppend("ISS-001", { finding: `${TITLE}. ${IMPACT}`, location: ["src/cache.ts"] }, "json", dir);
    await setPolicy(dir, "refuse");
    expect(JSON.parse((await create(dir)).output).data.id).toBe("ISS-002");
    expect(JSON.parse((await handleIssueCreate({ ...mk(TITLE), components: [], location: [] } as never, "json", dir)).output).data.id).toBe("ISS-003");
    const d2 = await board();
    await create(d2, TITLE, { dedupeKey: "k1" });
    await setPolicy(d2, "refuse");
    expect(JSON.parse((await create(d2, TITLE, { dedupeKey: "k1" })).output).meta).toEqual({ deduplicated: true });
  });

  it("force-new files under refuse with the advisory and records nothing; under advise it is a no-op", async () => {
    const dir = await board();
    await create(dir);
    await setPolicy(dir, "refuse");
    const out = JSON.parse((await create(dir, TITLE, { forceNew: true })).output);
    expect(out.data.id).toBe("ISS-002");
    expect(out.possibleDuplicates[0].displayId).toBe("ISS-001");
    expect((await issues(dir))[1]).not.toHaveProperty("possibleDuplicates");
    expect((await issues(dir))[1]).not.toHaveProperty("forceNew");
    const adv = await board();
    await create(adv);
    expect(JSON.parse((await create(adv, TITLE, { forceNew: true })).output).data.id).toBe("ISS-002");
  });

  it("the built CLI and MCP: refusal exit and message, --force-new and forceNew file", async () => {
    const dir = await board();
    await create(dir);
    await setPolicy(dir, "refuse");
    const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
    const args = ["issue", "create", "--title", TITLE, "--severity", "low", "--impact", IMPACT, "--components", "core", "--location", "src/cache.ts:10"];
    const refused = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: "utf-8", env: fx.env() });
    expect(refused.status).not.toBe(0);
    expect(refused.stdout + refused.stderr).toContain("Possible duplicates are open");
    expect(spawnSync(process.execPath, [CLI, ...args, "--force-new"], { cwd: dir, encoding: "utf-8", env: fx.env() }).status).toBe(0);
    const tools = captureTools(dir);
    const mcpArgs = { title: TITLE, severity: "low", impact: IMPACT, components: ["core"], location: ["src/cache.ts:10"] };
    const r = await tools.call("storybloq_issue_create", mcpArgs);
    expect(r.isError).toBe(true);
    expect(r.text).toContain("Possible duplicates are open");
    expect((await tools.call("storybloq_issue_create", { ...mcpArgs, forceNew: true })).isError).toBe(false);
    // Arguments cannot reach the internal option.
    const smuggled = await tools.call("storybloq_issue_create", { ...mcpArgs, recordPossibleDuplicates: true, possibleDuplicates: ["ISS-001"] } as never);
    expect(smuggled.isError).toBe(true);
    expect((await issues(dir)).every((i) => i.possibleDuplicates === undefined)).toBe(true);
  });
});

describe("ISS-1509 B2: the bounded search", () => {
  async function agreeing(n: number, failFirst: number): Promise<string> {
    // n open issues whose stripped titles all agree; the first `failFirst` in
    // search order (lowest display numbers, equal overlap) fail qualification
    // because they are only anchored by a component and share no body words.
    const dir = await board();
    for (let i = 1; i <= n; i++) {
      const fails = i <= failFirst;
      await handleIssueCreate({
        title: TITLE, severity: "low",
        impact: fails ? `zz${i}q unrelated words only here` : IMPACT,
        components: [fails ? "core" : "core"], relatedTickets: [], location: fails ? [] : ["src/cache.ts:1"],
      } as never, "json", dir);
      // Thirty bracket tags: stripped, the title agrees; unstripped, the matcher's gates fail.
      const tags = Array.from({ length: 30 }, (_, k) => `[tag${String.fromCharCode(97 + (k % 26))}${String.fromCharCode(97 + Math.floor(k / 26))}]`).join(" ");
      if (fails) await patch(dir, `ISS-${String(i).padStart(3, "0")}`, (r) => { r.title = `${tags} ${TITLE}`; });
    }
    return dir;
  }

  it(`a qualifier beyond the cap (${PRECHECK_CAP} fail first, the 11th qualifies): the create proceeds and the advisory reports it`, async () => {
    const dir = await agreeing(PRECHECK_CAP + 1, PRECHECK_CAP);
    const { state } = await loadProject(dir);
    const probe: PrecheckProbe = { titleTests: 0, fullScorings: 0 };
    const q = { title: TITLE, finding: IMPACT, locations: ["src/cache.ts:10"], components: ["core"] };
    const found = precheckPossibleDuplicates(state.activeIssues, q, "2026-12-06", probe);
    expect(probe.fullScorings).toBe(PRECHECK_CAP);
    expect(found).toEqual([]);
    await setPolicy(dir, "refuse");
    const out = JSON.parse((await create(dir)).output);
    expect(out.possibleDuplicates.map((m: { displayId: string }) => m.displayId)).toContain("ISS-011");
  });

  it("counts: one title test per anchored open candidate, no full scoring when no title passes", async () => {
    const dir = await board();
    for (let i = 0; i < 4; i++) await create(dir, `Parser bounds overflow number ${i}x`);
    await create(dir, "Unanchored", { components: ["ui"], location: ["src/zzz.ts"] });
    const { state } = await loadProject(dir);
    const probe: PrecheckProbe = { titleTests: 0, fullScorings: 0 };
    expect(precheckPossibleDuplicates(state.activeIssues, { title: TITLE, finding: IMPACT, locations: ["src/cache.ts"], components: ["core"] }, "2026-12-06", probe)).toEqual([]);
    expect(probe).toEqual({ titleTests: 4, fullScorings: 0 });
  });

  it("ties on overlap and display number fall back to the canonical id", async () => {
    const dir = await board();
    await create(dir);
    await create(dir);
    const { state } = await loadProject(dir);
    const [a, b] = state.activeIssues;
    const twins = [{ ...b!, id: "i-zzz", displayId: "ISS-001" }, { ...a!, id: "i-aaa", displayId: "ISS-001" }] as never[];
    const probe: PrecheckProbe = { titleTests: 0, fullScorings: 0 };
    const found = precheckPossibleDuplicates(twins, { title: TITLE, finding: IMPACT, locations: ["src/cache.ts"], components: ["core"] }, "2026-12-06", probe);
    // Equal overlap, display number and score: the canonical id decides, in the returned order itself.
    expect(found.map((m) => m.id)).toEqual(["i-aaa", "i-zzz"]);
  });
});

describe("ISS-1509 B2: the recovery routes", () => {
  it("offered when append would succeed; withheld with append's own reason otherwise", async () => {
    const dir = await board();
    await create(dir);
    const { state } = await loadProject(dir);
    const c = state.activeIssues[0]!;
    const many = (n: number) => Array.from({ length: n }, (_, k) => `src/f${k}.ts:${k}`);
    expect(appendRouteFor(c, "x", [...many(20), "./src/f0.ts", "src/f1.ts:99", "src/f2.ts", "src/f3.ts", "src/f4.ts"])).toMatchObject({ ok: true });
    expect(appendRouteFor(c, "x", many(21))).toEqual({ ok: false, reason: "21 locations; the limit is 20." });
    expect(appendRouteFor(c, "y".repeat(4000), [])).toMatchObject({ ok: true });
    expect(appendRouteFor(c, "y".repeat(4001), [])).toMatchObject({ ok: false, reason: expect.stringMatching(/4001 characters/) });
    expect(appendRouteFor(c, "   ", [])).toEqual({ ok: false, reason: "The finding is empty." });
    expect(appendRouteFor({ ...c, addenda: "bad" } as never, "x", [])).toMatchObject({ ok: false, reason: expect.stringMatching(/addenda is not an array/) });
    const full = Array.from({ length: 50 }, (_, i) => ({ id: `f${i}`, fingerprint: "d".repeat(64), date: "2026-11-01", text: "t" }));
    expect(appendRouteFor({ ...c, addenda: full } as never, "x", [])).toMatchObject({ ok: false, reason: expect.stringMatching(/50 addenda/) });
    expect(appendRouteFor({ ...c, status: "resolved" } as never, "x", [])).toMatchObject({ ok: false, reason: expect.stringMatching(/is resolved/) });
  });

  it("a candidate whose append is withheld says so in the refusal", async () => {
    const dir = await board();
    await create(dir);
    await patch(dir, "ISS-001", (r) => { r.addenda = Array.from({ length: 50 }, (_, i) => ({ id: `f${i}`, fingerprint: "d".repeat(64), date: "2026-11-01", text: "t" })); });
    await setPolicy(dir, "refuse");
    const err = await create(dir).then(() => null, (e) => e);
    expect(err.message).toContain("append not available: Issue ISS-001 holds 50 addenda");
  });

  it("every offered command runs: the CLI line in sh with the finding on stdin, and the MCP arguments", async () => {
    const dir = await board();
    await create(dir);
    await setPolicy(dir, "refuse");
    const hostile = "it's \"quoted\" $(touch pwned) `x`\nline two";
    const err = await create(dir, TITLE, { impact: `${IMPACT} ${hostile}`, location: ["src/cache.ts:10", "src/it's.ts"] }).then(() => null, (e) => e);
    const cliLine = (err.message as string).split("\n").find((l) => l.includes("CLI (the finding on stdin):"))!;
    const cmd = cliLine.slice(cliLine.indexOf("storybloq issue append"));
    const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
    const r = spawnSync("sh", ["-c", cmd.replace(/^storybloq /, `"${process.execPath}" "${CLI}" `)], { cwd: dir, input: `${IMPACT} ${hostile}`, encoding: "utf-8", env: fx.env() });
    expect(r.status).toBe(0);
    const after = (await issues(dir))[0]!;
    expect(after.addenda).toHaveLength(1);
    expect(after.addenda[0].location).toEqual(["src/cache.ts", "src/it's.ts"]);
    const mcpLine = (err.message as string).split("\n").find((l) => l.includes("MCP: storybloq_issue_append "))!;
    const mcpArgs = JSON.parse(mcpLine.slice(mcpLine.indexOf("{")));
    const tools = captureTools(dir);
    expect((await tools.call("storybloq_issue_append", { ...mcpArgs, finding: `${mcpArgs.finding} again` })).isError).toBe(false);
    expect((await issues(dir))[0]!.addenda).toHaveLength(2);
    expect(existsSync(join(dir, "pwned"))).toBe(false);
    expect(after.addenda[0].text).toBe(`${IMPACT} ${hostile}`);
  });
});

describe("ISS-1509 B2: the unattended filers record instead of refusing", () => {
  it("the internal option under refuse files and records the ids; under advise records nothing", async () => {
    const dir = await board();
    await create(dir);
    await setPolicy(dir, "refuse");
    await create(dir, TITLE, {}, { recordPossibleDuplicates: true });
    const { state } = await loadProject(dir);
    const first = state.activeIssues.find((i) => (i.displayId ?? i.id) === "ISS-001")!;
    expect((await issues(dir))[1]!.possibleDuplicates).toEqual([first.id]);
    const adv = await board();
    await create(adv);
    await create(adv, TITLE, {}, { recordPossibleDuplicates: true });
    expect((await issues(adv))[1]).not.toHaveProperty("possibleDuplicates");
  });

  it("the stage deferral drain records under refuse", async () => {
    const dir = await board();
    const sDir = join(dir, ".story", "sessions", "s1");
    await handleIssueCreate({ title: "[correctness] The retry bound is off by one", severity: "high", impact: "The retry bound is off by one", components: ["autonomous"], relatedTickets: [], location: [] } as never, "json", dir);
    await setPolicy(dir, "refuse");
    await mkdir(sDir, { recursive: true });
    const now = new Date().toISOString();
    const state = {
      schemaVersion: 1, sessionId: "00000000-0000-0000-0000-0000000000b2", recipe: "coding", state: "CODE_REVIEW", revision: 1, status: "active",
      reviews: { plan: [], code: [] }, completedTickets: [], finalizeCheckpoint: null,
      git: { branch: "main", mergeBase: "abc123", expectedHead: "abc123" },
      lease: { workspaceId: "test", lastHeartbeat: now, expiresAt: now },
      contextPressure: { level: "low", guideCallCount: 0, ticketsCompleted: 0, compactionCount: 0, eventsLogBytes: 0 },
      pendingProjectMutation: null, resumeFromRevision: null, preCompactState: null, compactPending: false, compactPreparedAt: null, resumeBlocked: false,
      terminationReason: null, waitingForRetry: false, lastGuideCall: now, startedAt: now, guideCallCount: 5,
      config: { maxTicketsPerSession: 5, compactThreshold: "high", reviewBackends: ["lenses"] },
      ticket: { id: "T-001", displayId: "T-001", title: "x", claimed: true, risk: "low" }, filedDeferrals: [], pendingDeferrals: [], deferralsUnfiled: false, resolvedIssues: [], currentIssue: null,
      codeReviewRoundCounter: null, pendingCeilingEscalation: null,
    } as never;
    const recipe = { id: "coding", pipeline: ["PICK_TICKET", "PLAN", "PLAN_REVIEW", "IMPLEMENT", "CODE_REVIEW", "FINALIZE", "COMPLETE"], postComplete: [], stages: {}, dirtyFileHandling: "block", defaults: { maxTicketsPerSession: 5, compactThreshold: "high", reviewBackends: ["lenses"] } } as never;
    const ctx = new StageContext(dir, sDir, state, recipe);
    await ctx.fileDeferredFindings([{ severity: "major", category: "correctness", description: "The retry bound is off by one", disposition: "deferred" }] as never, "code");
    const filed = (await issues(dir)).filter((i) => i.impact === "The retry bound is off by one");
    expect(filed).toHaveLength(2);
    expect(filed[1]!.possibleDuplicates).toHaveLength(1);
  });

  it("the lens synthesize filing records under refuse, on its first attempt and on the retry without source refs", async () => {
    for (const breakSource of [false, true]) {
      const root = await board();
      await writeFile(join(root, "source.ts"), "const value = risky();\n", "utf8");
      const tools = new Map<string, { config: { inputSchema: unknown }; handler: (a: unknown) => Promise<{ content: Array<{ text: string }> }> }>();
      registerAllTools({ registerTool: (n: string, c: never, h: never) => tools.set(n, { config: c, handler: h }) } as never, root);
      const tool = tools.get("storybloq_review_lenses_synthesize")!;
      const empty = { status: "ok", findings: [], error: null, notes: null };
      const finding = { id: "eh", severity: "major", category: "unchecked-error", file: "source.ts", line: 1, snippet: { quote: "const value = risky();", startLine: 1 }, description: "A pre-existing risky call is unchecked.", suggestion: "Handle it.", confidence: 0.95 };
      const run = (reviewId: string) => tool.handler(toolSchema(tool.config.inputSchema as never).parse({
        stage: "CODE_REVIEW", reviewId, reviewRound: 1,
        activeLenses: ["security", "error-handling", "clean-code", "concurrency"],
        skippedLenses: ["performance", "api-design", "test-quality", "accessibility", "data-safety"],
        lensResults: [{ lens: "security", output: empty }, { lens: "error-handling", output: { ...empty, findings: [finding] } }, { lens: "clean-code", output: empty }, { lens: "concurrency", output: empty }],
        diff: "diff --git a/changed.ts b/changed.ts\n--- a/changed.ts\n+++ b/changed.ts\n@@ -1 +1 @@\n-old\n+new",
        changedFiles: ["changed.ts"],
      }));
      await run("r1");
      await setPolicy(root, "refuse");
      if (breakSource) await rm(join(root, "source.ts"));
      await run("r2");
      const all = await issues(root);
      expect(all).toHaveLength(2);
      expect(all[1]!.possibleDuplicates).toEqual([all[0]!.id]);
      if (breakSource) expect(all[1]!.sourceRefs).toBeUndefined();
    }
  });

  it("the guide's pending-deferral drain passes the option (source check; the e2e path is the ceiling suite)", () => {
    const src = readFileSync(fileURLToPath(new URL("../../src/autonomous/guide.ts", import.meta.url)), "utf-8");
    const call = src.slice(src.indexOf("async function drainPendingDeferrals"), src.indexOf("async function drainPendingDeferrals") + 4000);
    expect(call).toMatch(/handleIssueCreate\([\s\S]*?"json",\s*root,[\s\S]*?\{ recordPossibleDuplicates: true \},\s*\)/);
  });

  it("a recovery record's fingerprint is unchanged by the recorded field: its own result is still recognised", async () => {
    const dir = await board();
    await create(dir);
    await setPolicy(dir, "refuse");
    await create(dir, TITLE, { dedupeKey: "deferral:s:fp" }, { recordPossibleDuplicates: true });
    const written = (await issues(dir))[1]!;
    expect(written.possibleDuplicates).toHaveLength(1);
    const { possibleDuplicates: _recorded, ...without } = written;
    expect(issueCreateFingerprint(written)).not.toBeNull();
    expect(issueCreateFingerprint(written)).toEqual(issueCreateFingerprint(without));
  });

  it("Codex E1: a hostile stored display id never enters an executable command", async () => {
    const dir = await board();
    await create(dir);
    const evil = "ISS-001$(touch hacked)`touch hacked2`;touch hacked3";
    await patch(dir, "ISS-001", (r) => { r.displayId = evil; });
    await setPolicy(dir, "refuse");
    const err = await create(dir).then(() => null, (e) => e);
    expect(err?.code).toBe("conflict");
    const cliLine = (err.message as string).split("\n").find((l) => l.includes("CLI (the finding on stdin):"))!;
    const cmd = cliLine.slice(cliLine.indexOf("storybloq issue append"));
    expect(cmd).not.toContain("touch");
    const { state } = await loadProject(dir);
    const canonical = state.activeIssues[0]!.id;
    expect(cmd.startsWith(`storybloq issue append ${shellArg(canonical)} --stdin`)).toBe(true);
    const CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
    const r = spawnSync("sh", ["-c", cmd.replace(/^storybloq /, `"${process.execPath}" "${CLI}" `)], { cwd: dir, input: IMPACT, encoding: "utf-8", env: fx.env() });
    expect(r.status).toBe(0);
    for (const f of ["hacked", "hacked2", "hacked3"]) expect(existsSync(join(dir, f))).toBe(false);
    // The other printed commands quote a stored id too, and leave ordinary ids as they were.
    const view = { container: "malformed", entries: [], malformed: [], total: 0 } as never;
    expect(appendContainerRefusal(view, evil)!.message).toContain(`storybloq issue meta unset ${shellArg(evil)} addenda`);
    expect(appendNewEntryRefusal({ status: "resolved" }, { container: "array", entries: [], malformed: [], total: 0 } as never, evil, "x", [])!.message).toContain(`storybloq issue update ${shellArg(evil)} --status open`);
    // validate's repair commands quote it too.
    await patch(dir, evil, (rec) => { rec.addenda = "bad"; rec.possibleDuplicates = "bad"; });
    const ctx = { ...(await loadProject(dir)), root: dir, handoversDir: join(dir, ".story", "handovers"), format: "json" } as never;
    const validated = (await handleValidate(ctx)).output as string;
    expect(validated).toContain(JSON.stringify(`storybloq issue meta unset ${shellArg(evil)} addenda`).slice(1, -1));
    expect(validated).toContain(JSON.stringify(`storybloq issue meta unset ${shellArg(evil)} possibleDuplicates`).slice(1, -1));
    expect(shellArg(evil)).toBe(`'${evil}'`);
    expect(shellArg("ISS-001")).toBe("ISS-001");
    expect(shellArg("it's")).toBe(`'it'\\''s'`);
  });
});
