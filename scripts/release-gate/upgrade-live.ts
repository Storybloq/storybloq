/**
 * T-570 slice 2 part A: the LIVE steps behind R16, run in the gate scenario
 * through scenarioEnv (PATH = <shim>:/usr/bin:/bin). A `storybloq` shim in
 * the shim directory decides which CLI git's merge driver resolves to; every
 * call is logged to <root>/shim-log.jsonl. Boards are built ONLY with the
 * published 1.16.0; the candidate is the INSTALLED tarball (R11's prefix).
 *
 * Expected changes are source-cited at 9244bda8:
 * - ticket update --status: `status` (src/cli/commands/ticket.ts:678) and
 *   `updatedDate` = today (src/core/metadata-touch.ts:54); nothing else.
 * - note create: one new note, status "active", createdDate and updatedDate
 *   today, the given content and tags (src/cli/commands/note.ts:131-176).
 * - ruling create with no cites or answers: one new ruling file, nothing else
 *   (src/cli/commands/ruling.ts:713-716, writeRulingUnlocked createOnly).
 * - candidate team setup: config `team.mergeDriverVersion` (team-setup.ts:398)
 *   and `team.minCliVersion` only when the fence loop raises it (:400-416);
 *   the tracked journey block between the markers at team-setup.ts:141-142,
 *   before the checkpoint block (:92-93); the protocol 6 registration
 *   MERGE_DRIVER_V6_CMD (:51).
 * - journey create: exactly {id, title, scope, children: [], createdDate}
 *   plus notes when given (src/core/journey-write.ts:239).
 * - journey update: notes only, or children only (journey-write.ts:254ff;
 *   no update timestamp exists).
 * Journeys have no MCP tools at 9244bda8 (nothing under src/mcp names them),
 * so journey refusals are CLI only; MCP is exercised by note create and reads.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkExpectation, cliRefusal, teamConfigProblem, inventoryDiff, mcpRefusal, outcomeOf, parseGitMergeConfig, sb1160Identity, takeInventory,
  type Expectation, type Inventory, type McpOutcome, type Step, type StepOutcome,
} from "./upgrade.js";
import { runInScenarioEnv, scenarioEnv, writeShim, type Scenario } from "./isolate.js";
import { didNotExit, exitProblem, type ExecResult } from "./rows.js";

export const JOURNEY_NOT_READY = /journey writes are not ready on this team board/;
const V6_CMD = "storybloq merge-driver --protocol 6 %O %A %B %P";
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const GIT = "/usr/bin/git";
/**
 * A2: the ONLY paths left out of the inventory, each a derived cache a READ
 * may rewrite: the decisions projection the Mac app reads, written whole by
 * `projection write` and refreshed on reads (src/cli/commands/projection.ts:28,
 * src/cli/register.ts:348). Every other path under .story is inventoried,
 * whatever git ignores, and the ignore rules themselves are inventoried.
 */
export const DERIVED_CACHES: ReadonlySet<string> = new Set([join(".story", "cache", "decisions-projection.json")]);
/**
 * A legacy item (display-id filename) gains `displayId` equal to its id when it
 * is rewritten: the loader stamps it (src/core/project-loader.ts:2555-2556) and
 * the content projection ignores it (:653). The published 1.16.0 does the same.
 */
const legacyDisplayId = (display: string) => (v: unknown) => v === undefined || v === display;
const ID = ["-c", "user.name=release-gate", "-c", "user.email=release-gate@example.invalid", "-c", "commit.gpgsign=false"];

export interface UpgradeContext {
  readonly s: Scenario;
  /** The published 1.16.0 dist/cli.js (absolute). */
  readonly old: string;
  /** The candidate's installed dist/cli.js (absolute). */
  readonly candidate: string;
  readonly stepTimeoutMs?: number;
}

/** 1.16.0 prints a skill-refresh advisory on every command outside a global install; it is noise here, never the error. */
const SKILL_NOISE = /^storybloq: skill files not refreshed:.*$/gm;
const asExec = (r: ReturnType<typeof runInScenarioEnv>): ExecResult => ({
  status: r.status, stdout: String(r.stdout ?? ""), stderr: String(r.stderr ?? "").replace(SKILL_NOISE, "").trim(),
  ...(r.error ? { error: `${(r.error as NodeJS.ErrnoException).code ?? r.error.name}: ${r.error.message}` } : {}),
});

export function liveUpgrade(c: UpgradeContext): { prereq: () => string | null; steps: (kind: "team" | "ordinary") => Step[] } {
  const { s } = c;
  const shim = join(s.root, "upgrade-shim");
  const log = join(s.root, "shim-log.jsonl");
  mkdirSync(shim, { recursive: true });
  const select = (target: string) => writeShim(s, shim, "storybloq", target, log);
  select(c.old);
  const env = scenarioEnv(s, { shimDir: shim });
  const t = c.stepTimeoutMs ?? 180_000;
  const node = (bin: string, cwd: string, args: readonly string[]) => asExec(runInScenarioEnv(s, env, bin, args, { cwd, timeoutMs: t }));
  const git = (cwd: string, args: readonly string[]) => asExec(runInScenarioEnv(s, env, GIT, args, { cwd, timeoutMs: t, node: false }));
  const old = (cwd: string, ...args: string[]) => node(c.old, cwd, args);
  const cand = (cwd: string, ...args: string[]) => node(c.candidate, cwd, args);
  const inv = (board: string): Inventory => takeInventory(board, () => {
    const m = parseGitMergeConfig(git(board, ["config", "--local", "--get-regexp", "^merge\\."]));
    if (m === null) throw new Error("git merge config unreadable");
    return m;
  }, DERIVED_CACHES);
  const text = (board: string) => (rel: string) => (existsSync(join(board, rel)) ? readFileSync(join(board, rel), "utf-8") : null);
  const must = (what: string, r: ExecResult): void => {
    const p = exitProblem(what, r);
    if (p !== null) throw Object.assign(new Error(`${p.reason}: ${(r.stderr || r.stdout).trim().split("\n").slice(0, 2).join(" | ")}`), { gateStatus: p.status });
  };
  /** Runs a step body; a thrown `must` from a fixture or setup action is INCOMPLETE, from a candidate write FAIL by its status. */
  const body = (fn: () => StepOutcome | Promise<StepOutcome>) => async (): Promise<StepOutcome> => {
    try {
      return await fn();
    } catch (e) {
      const st = (e as { gateStatus?: "FAIL" | "INCOMPLETE" }).gateStatus ?? "INCOMPLETE";
      return { ok: false, status: st, detail: (e as Error).message };
    }
  };
  /** A candidate write with its exact expectation against a fresh inventory. */
  const write = (board: string, what: string, run: () => ExecResult | McpOutcome | Promise<ExecResult | McpOutcome>, exp: Expectation): Promise<StepOutcome> =>
    (async () => {
      const before = inv(board);
      const beforeText = Object.fromEntries(Object.keys(exp.text ?? {}).map((f) => [f, text(board)(f)]));
      const r = await run();
      if ("kind" in r) {
        if (r.kind === "transport") return { ok: false, status: "INCOMPLETE", detail: `${what}: the MCP call did not complete: ${r.reason}` };
        if (r.isError) return { ok: false, status: "FAIL", detail: `${what}: MCP error: ${r.text.split("\n")[0]}` };
      } else {
        const p = exitProblem(what, r);
        if (p !== null) return { ok: false, status: p.status, detail: `${p.reason}: ${(r.stderr || r.stdout).trim().split("\n").slice(-2).join(" | ")}` };
      }
      return outcomeOf(checkExpectation(before, inv(board), exp, text(board), (f) => beforeText[f] ?? null).map((p) => `${what}: ${p}`), `${what}: exactly the expected change`);
    })();
  /** A refusal: fresh byte inventory before, a completed refusal with the text, the inventory byte-equal after. */
  const refusal = async (board: string, what: string, run: () => ExecResult | Promise<McpOutcome>, pattern: RegExp): Promise<StepOutcome> => {
    const before = inv(board);
    const r = await run();
    const bad = "kind" in r ? mcpRefusal(r, pattern) : cliRefusal(r, pattern);
    if (bad !== null) return { ok: false, status: bad.status, detail: `${what}: ${bad.reason}` };
    return outcomeOf(inventoryDiff(before, inv(board)).map((p) => `${what} refused but changed the board: ${p}`), `${what}: refused, nothing changed`);
  };

  const fileOf = (i: Inventory, displayId: string): string => {
    const hit = Object.entries(i.files).filter(([, e]) => {
      const j = e.json as { id?: string; displayId?: string } | undefined;
      return j !== undefined && (j.displayId === displayId || j.id === displayId);
    });
    if (hit.length !== 1) throw new Error(`${displayId}: ${hit.length} files claim it`);
    return hit[0]![0];
  };
  const idOf = (i: Inventory, file: string) => (i.files[file]!.json as { id: string }).id;
  const journeyFile = (i: Inventory) => {
    const js = Object.keys(i.files).filter((f) => f.startsWith(".story/journeys/") && f.endsWith(".json"));
    if (js.length !== 1) throw new Error(`${js.length} journey files`);
    return js[0]!;
  };
  const commitAll = (board: string, msg: string) => {
    must("git add", git(board, ["add", "-A"]));
    must(`git commit (${msg})`, git(board, [...ID, "commit", "-q", "--allow-empty", "-m", msg]));
  };

  const boards = join(s.root, "boards");
  let candidateVersion = "";
  const setupWhy: string[] = [];
  const fixtureIds: Record<string, { acceptedRuling?: string; arrangement?: string }> = {};
  const remoteOf = (k: string) => join(boards, `${k}-remote.git`);
  const A = (k: string) => join(boards, `${k}-a`);
  const B = (k: string) => join(boards, `${k}-b`);

  // ---------------- fixture (1.16.0 only)
  const build = (k: "team" | "ordinary"): Step => ({
    name: `fixture ${k}: populated with the published 1.16.0`,
    kind: "fixture",
    run: body(() => {
      select(c.old);
      mkdirSync(boards, { recursive: true });
      must("git init --bare", git(boards, ["init", "-q", "--bare", "-b", "main", remoteOf(k)]));
      must("git clone", git(boards, ["clone", "-q", remoteOf(k), A(k)]));
      const a = A(k);
      must("1.16.0 init", old(a, "init", "--name", `gate-${k}`));
      must("ticket 1", old(a, "ticket", "create", "--title", "First", "--type", "task"));
      must("ticket 2", old(a, "ticket", "create", "--title", "Second", "--type", "task", "--blocked-by", "T-001"));
      must("ticket 3", old(a, "ticket", "create", "--title", "Umbrella", "--type", "feature"));
      must("ticket 4", old(a, "ticket", "create", "--title", "Child", "--type", "task", "--parent-ticket", "T-003"));
      must("issue 1", old(a, "issue", "create", "--title", "An issue", "--severity", "medium", "--impact", "i", "--related-tickets", "T-002"));
      must("issue 2", old(a, "issue", "create", "--title", "Another", "--severity", "low", "--impact", "i"));
      must("note 1", old(a, "note", "create", "--content", "first note", "--tags", "gate"));
      must("note 2", old(a, "note", "create", "--content", "second note"));
      must("lesson 1", old(a, "lesson", "create", "--title", "L one", "--context", "c", "--source", "manual", "--content", "x"));
      must("lesson 2", old(a, "lesson", "create", "--title", "L two", "--context", "c", "--source", "manual", "--content", "y"));
      must("handover", old(a, "handover", "create", "--content", "# fixture\n", "--slug", "fixture"));
      must("ruling create", old(a, "ruling", "create", "--text", "Fixture ruling", "--attribution", "owner-direct", "--date", "2026-12-01", "--client-task-id", "release-gate-fixture"));
      const prop = old(a, "ruling", "propose", "--text", "Proposed fixture ruling for the release gate", "--attribution", "owner-direct", "--date", "2026-12-01", "--client-task-id", "release-gate-fixture");
      must("ruling propose", prop);
      const pm = /Proposed ruling (r-[0-9a-z]{16}) \(revision ([0-9a-f]{64})\)/.exec(prop.stdout);
      if (!pm) throw new Error("ruling propose printed no id and revision");
      must("ruling accept", old(a, "ruling", "accept", pm[1]!, "--revision", pm[2]!, "--attribution", "owner-direct", "--date", "2026-12-02", "--client-task-id", "release-gate-fixture"));
      fixtureIds[k] = { ...(fixtureIds[k] ?? {}), acceptedRuling: pm[1]! };
      const arr = old(a, "arrangement", "create", "--unreachability-irreversible", "hold", "--bounds", "T-001", "--party", "role=pen,client=claude,identityAnchor=gate-pen", "--party", "role=worker,client=claude,identityAnchor=gate-worker");
      must("arrangement create", arr);
      const am = /Created arrangement (a-[0-9a-z]{16})/.exec(arr.stdout);
      if (!am) throw new Error("arrangement create printed no id");
      fixtureIds[k] = { ...(fixtureIds[k] ?? {}), arrangement: am[1]! };
      commitAll(a, "fixture base"); // a capability stamps HEAD, so the board needs a commit first
      must("capability", old(a, "capability", "add", "--id", "cap-gate", "--name", "Gate cap", "--summary", "s", "--contract", "c", "--entry", ".story/config.json"));
      must("term", old(a, "term", "add", "--id", "term-gate", "--term", "gate term", "--definition", "d"));
      if (k === "team") {
        must("1.16.0 team init", old(a, "team", "init"));
        must("1.16.0 team setup", old(a, "team", "setup"));
      }
      // V1: enable checkpoints AFTER team mode so the tracked block and driver exist on the team board.
      must("1.16.0 checkpoint enable", old(a, "checkpoint", "enable"));
      must("checkpoint", old(a, "checkpoint", "create", "--kind", "decision", "--title", "Gate checkpoint", "--owner", "owner", "--question", "q?"));
      // Unknown keys, written straight into the files.
      const cfgPath = join(a, ".story", "config.json");
      const cfg = JSON.parse(readFileSync(cfgPath, "utf-8")) as Record<string, unknown>;
      writeFileSync(cfgPath, JSON.stringify({ ...cfg, "x-gate-unknown": { keep: [1, 2] } }, null, 2) + "\n");
      const i0 = inv(a);
      const t2 = fileOf(i0, "T-002");
      writeFileSync(join(a, t2), JSON.stringify({ ...(i0.files[t2]!.json as object), "x-gate-field": "kept" }, null, 2) + "\n");
      if (k === "team") {
        const attrs = text(a)(".story/.gitattributes") ?? "";
        if (!attrs.includes("# storybloq-checkpoint-begin") || !attrs.includes("# storybloq-checkpoint-end")) throw new Error("the team fixture has no complete checkpoint block after 1.16.0's checkpoint enable");
        const drivers = Object.entries(inv(a).gitConfig).filter(([key]) => key.endsWith(".driver"));
        if (drivers.length === 0) throw new Error("the team fixture has no merge driver registered");
      }
      commitAll(a, `fixture ${k}`);
      must("git push", git(a, ["push", "-q", "origin", "HEAD:main"]));
      return { ok: true, detail: `${Object.keys(inv(a).files).length} ledger files` };
    }),
  });

  // ---------------- candidate steps
  const readsAndWrites = (k: string): Step => ({
    name: `${k}: candidate reads and ordinary writes (CLI and MCP)`,
    kind: "candidate",
    run: body(async () => {
      select(c.candidate);
      const a = A(k);
      const i0 = inv(a);
      for (const args of [["status"], ["validate"], ["ticket", "get", "T-002"], ["checkpoint", "list"]]) {
        const r = cand(a, ...args);
        const p = exitProblem(`candidate ${args.join(" ")}`, r);
        if (p !== null) return { ok: false, status: p.status, detail: `${p.reason}: ${(r.stderr || r.stdout).trim().split("\n").slice(-1)[0] ?? ""}` };
      }
      const ids = fixtureIds[k] ?? {};
      if (!ids.acceptedRuling || !ids.arrangement) return { ok: false, status: "INCOMPLETE", detail: "the fixture ids are missing" };
      for (const [args, want] of [
        [["ticket", "get", "T-002"], "Second"],
        [["ruling", "get", ids.acceptedRuling], "Proposed fixture ruling for the release gate"],
        [["arrangement", "get", ids.arrangement], "Parties: pen (claude), worker (claude)"],
      ] as const) {
        const g = cand(a, ...args);
        const p = exitProblem(`candidate ${args.join(" ")}`, g);
        if (p !== null) return { ok: false, status: p.status, detail: `${p.reason}: ${(g.stderr || g.stdout).trim().split("\n")[0] ?? ""}` };
        if (!g.stdout.includes(want)) return { ok: false, status: "FAIL", detail: `candidate ${args.join(" ")} does not show ${JSON.stringify(want)}` };
      }
      for (const [tool, args, want] of [["storybloq_status", {}, ""], ["storybloq_ticket_get", { id: "T-002" }, "Second"]] as const) {
        const rr = mcp(a, tool, args);
        if (rr.kind === "transport") return { ok: false, status: "INCOMPLETE", detail: `MCP ${tool}: ${rr.reason}` };
        if (rr.isError) return { ok: false, status: "FAIL", detail: `MCP ${tool} errored: ${rr.text.split("\n")[0]}` };
        if (!rr.text.includes(want)) return { ok: false, status: "FAIL", detail: `MCP ${tool} does not show ${JSON.stringify(want)}` };
      }
      const readDiff = inventoryDiff(i0, inv(a));
      if (readDiff.length > 0) return { ok: false, status: "FAIL", detail: `reads changed the board: ${readDiff.join("; ")}` };
      const t2 = fileOf(i0, "T-002");
      for (const o of [
        await write(a, "ticket update T-002 --status inprogress", () => cand(a, "ticket", "update", "T-002", "--status", "inprogress"), { changes: [{ file: t2, fields: { status: "inprogress", updatedDate: today(), displayId: legacyDisplayId("T-002") } }] }),
        await write(a, "ruling create", () => cand(a, "ruling", "create", "--text", "Candidate ruling: the release gate records this ruling to prove ordinary writes still land on an upgraded board", "--context", "Does the candidate still write rulings on a 1.16.0 board?", "--attribution", "owner-direct", "--date", "2026-12-08", "--client-task-id", "release-gate-fixture"), {
          creates: [{ dir: ".story/rulings", count: 1, check: rulingCheck("Candidate ruling: the release gate records this ruling to prove ordinary writes still land on an upgraded board", "2026-12-08", true) }],
        }),
        await write(a, "note create (CLI)", () => cand(a, "note", "create", "--content", "candidate note", "--tags", "gate"), { creates: [{ dir: ".story/notes", count: 1, check: noteCheck("candidate note", ["gate"], nextNoteId(inv(a)), k === "team") }] }),
        await write(a, "note create (MCP)", () => mcp(a, "storybloq_note_create", { content: "mcp note" }), { creates: [{ dir: ".story/notes", count: 1, check: noteCheck("mcp note", [], nextNoteId(inv(a)), k === "team") }] }),
      ]) if (!o.ok) return o;
      commitAll(a, "candidate writes");
      return { ok: true, detail: "reads byte-neutral; ticket update, ruling create, note create (CLI and MCP) exactly as expected" };
    }),
  });
  /**
   * A4: a created note (src/cli/commands/note.ts:148-176). Off team mode: id =
   * the next N-number (nextNoteID), fields {id, title, content, tags, status,
   * createdDate, updatedDate}. On a team board: a canonical n- id
   * (allocateTeamNoteId), displayId = the next N-number, plus createdAt (ISO).
   * Filename = id; title null without --title; the requested content and tags.
   */
  const noteCheck = (content: string, tags: readonly string[], display: string, team: boolean) => (j: unknown, file: string) => {
    const n = (j ?? {}) as Record<string, unknown>;
    const keys = Object.keys(n).sort().join(",");
    const want = team ? "content,createdAt,createdDate,displayId,id,status,tags,title,updatedDate" : "content,createdDate,id,status,tags,title,updatedDate";
    if (keys !== want) return `fields ${keys}, expected ${want}`;
    if (file !== join(".story", "notes", `${String(n.id)}.json`)) return `id ${String(n.id)} does not match ${file}`;
    if (team) {
      if (!/^n-[0-9a-z]{16}$/.test(String(n.id))) return `id ${String(n.id)} is not canonical`;
      if (n.displayId !== display) return `displayId ${String(n.displayId)}, expected ${display}`;
      const at = Date.parse(String(n.createdAt));
      if (!Number.isFinite(at) || Math.abs(Date.now() - at) > 3_600_000) return `createdAt ${String(n.createdAt)} is not now`;
    } else if (n.id !== display) return `id ${String(n.id)}, expected ${display}`;
    if (n.content !== content) return `content ${JSON.stringify(n.content)}`;
    if (JSON.stringify(n.tags) !== JSON.stringify(tags)) return `tags ${JSON.stringify(n.tags)}, expected ${JSON.stringify(tags)}`;
    if (n.title !== null) return `title ${JSON.stringify(n.title)}, expected null`;
    if (n.status !== "active") return `status ${JSON.stringify(n.status)}`;
    if (n.createdDate !== today() || n.updatedDate !== today()) return "createdDate/updatedDate are not today";
    return null;
  };
  /** The note allocator's next id: highest N-number + 1 (ID allocation, CLAUDE.md), zero-padded to 3. */
  const nextNoteId = (i: Inventory) => {
    const nums = Object.values(i.files).flatMap((e) => [(e.json as { id?: string } | undefined)?.id, (e.json as { displayId?: string } | undefined)?.displayId]).filter((x): x is string => typeof x === "string" && /^N-\d+$/.test(x)).map((x) => Number(x.slice(2)));
    return `N-${String(Math.max(0, ...nums) + 1).padStart(3, "0")}`;
  };
  /**
   * A4: a created ruling has exactly the record fields both releases write
   * (acceptance, attribution, date, id, proposesToSupersede, recordedBy,
   * scopeTags, status, supersedes, text, plus narrative when context is given),
   * a canonical r- id equal to its filename, status accepted, and the requested
   * text, attribution and date.
   */
  const rulingCheck = (text: string, date: string, narrative: boolean) => (j: unknown, file: string) => {
    const o = (j ?? {}) as Record<string, unknown>;
    const want = ["acceptance", "attribution", "date", "id", ...(narrative ? ["narrative"] : []), "proposesToSupersede", "recordedBy", "scopeTags", "status", "supersedes", "text"].join(",");
    const keys = Object.keys(o).sort().join(",");
    if (keys !== want) return `fields ${keys}, expected ${want}`;
    if (!/^r-[0-9a-z]{16}$/.test(String(o.id)) || file !== join(".story", "rulings", `${String(o.id)}.json`)) return `id ${String(o.id)} does not match ${file}`;
    if (o.text !== text || o.attribution !== "owner-direct" || o.date !== date || o.status !== "accepted") return `text, attribution, date or status differ (${String(o.status)})`;
    return null;
  };
  const journeyCreate = (cwd: string, title: string) => () => cand(cwd, "journey", "create", "--title", title, "--scope", "release");
  const journeyCheck = (title: string) => (j: unknown) => {
    const o = j as Record<string, unknown>;
    const keys = Object.keys(o).sort().join(",");
    if (keys !== "children,createdDate,id,scope,title") return `fields ${keys}, expected children, createdDate, id, scope, title`;
    if (o.title !== title || o.scope !== "release" || !Array.isArray(o.children) || (o.children as unknown[]).length !== 0 || o.createdDate !== today()) return "wrong content";
    return /^j-[0-9a-z]{16}$/.test(String(o.id)) ? null : `id ${String(o.id)} is not canonical`;
  };

  const teamSteps: Step[] = [
    readsAndWrites("team"),
    {
      name: "team: journey create refuses before the candidate's team setup",
      kind: "candidate",
      run: body(() => refusal(A("team"), "journey create before setup", journeyCreate(A("team"), "Too early"), /no journey block/)),
    },
    {
      name: "team: the candidate's team setup",
      kind: "candidate",
      run: body(async () => {
        const a = A("team");
        const before = inv(a);
        const o = await write(a, "candidate team setup", () => cand(a, "team", "setup"), teamSetupExpect(before));
        if (!o.ok) return o;
        commitAll(a, "candidate team setup");
        must("git push", git(a, ["push", "-q", "origin", "HEAD:main"]));
        return o;
      }),
    },
    {
      name: "team: journey create refuses before the fence",
      kind: "candidate",
      run: body(() => refusal(A("team"), "journey create before the fence", journeyCreate(A("team"), "Before fence"), /journeyMinCliVersion is not set/)),
    },
    {
      name: "team: the fence, then journey create, committed and pushed",
      kind: "candidate",
      run: body(async () => {
        const a = A("team");
        const cfg = ".story/config.json";
        const f = await write(a, "team config set journeyMinCliVersion 1.20.0", () => cand(a, "team", "config", "set", "journeyMinCliVersion", "1.20.0"), { changes: [{ file: cfg, fields: { journeyMinCliVersion: "1.20.0" } }] });
        if (!f.ok) return f;
        const j = await write(a, "journey create", journeyCreate(a, "Gate journey"), { creates: [{ dir: ".story/journeys", count: 1, check: journeyCheck("Gate journey") }] });
        if (!j.ok) return j;
        commitAll(a, "fence and journey");
        must("git push", git(a, ["push", "-q", "origin", "HEAD:main"]));
        return { ok: true, detail: "fence set (only that key); one journey created with exactly its fields" };
      }),
    },
    {
      name: "team: a concurrent journey edit merges through the candidate's protocol 6 driver",
      kind: "candidate",
      run: body(async () => {
        const a = A("team");
        const b = B("team");
        must("git clone B", git(boards, ["clone", "-q", remoteOf("team"), b]));
        must("candidate team setup in B", cand(b, "team", "setup"));
        if (git(a, ["rev-parse", "HEAD"]).stdout.trim() !== git(b, ["rev-parse", "HEAD"]).stdout.trim()) return { ok: false, status: "INCOMPLETE", detail: "A and B do not share the base commit" };
        const jf = journeyFile(inv(a));
        const jid = idOf(inv(a), jf);
        const n = await write(a, "journey update --notes (A)", () => cand(a, "journey", "update", jid, "--notes", "from A"), { changes: [{ file: jf, fields: { notes: "from A" } }] });
        if (!n.ok) return n;
        commitAll(a, "A: notes");
        must("git push A", git(a, ["push", "-q", "origin", "HEAD:main"]));
        const t1 = idOf(inv(b), fileOf(inv(b), "T-001"));
        const ch = await write(b, "journey update --add-child (B)", () => cand(b, "journey", "update", jid, "--add-child", "T-001"), { changes: [{ file: jf, fields: { children: [t1] } }] });
        if (!ch.ok) return ch;
        commitAll(b, "B: child");
        const logBefore = existsSync(log) ? readFileSync(log, "utf-8").split("\n").length : 0;
        must("git fetch B", git(b, ["fetch", "-q", "origin"]));
        const m = git(b, [...ID, "merge", "--no-edit", "origin/main"]);
        if (didNotExit(m) || m.status !== 0) return { ok: false, status: didNotExit(m) ? "INCOMPLETE" : "FAIL", detail: `the merge did not succeed: ${(m.stderr || m.stdout).trim().split("\n").slice(-2).join(" | ")}` };
        const calls = readFileSync(log, "utf-8").split("\n").slice(logBefore - 1).filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as { target: string; argv: string[] });
        const v6 = calls.filter((x) => x.target === c.candidate && x.argv[0] === "merge-driver" && x.argv[1] === "--protocol" && x.argv[2] === "6" && x.argv.at(-1) === jf);
        if (v6.length === 0) return { ok: false, status: "FAIL", detail: `no candidate merge-driver --protocol 6 call for ${jf} (calls: ${calls.map((x) => x.argv.slice(0, 3).join(" ")).join(", ")})` };
        const merged = JSON.parse(readFileSync(join(b, jf), "utf-8")) as { notes?: string; children?: string[] };
        if (merged.notes !== "from A" || JSON.stringify(merged.children) !== JSON.stringify([t1])) return { ok: false, status: "FAIL", detail: `the merged journey lost an edit: ${JSON.stringify(merged)}` };
        const conflicts = cand(b, "conflicts", "list", "--format", "json");
        let items: unknown = null;
        try {
          items = JSON.parse(conflicts.stdout);
        } catch {
          items = null;
        }
        // `conflicts list --format json`: {ok, data: {hasConflicts, items}, journeyScanComplete, ...}.
        const cl = items as { ok?: boolean; data?: { hasConflicts?: boolean; items?: unknown[] }; journeyScanComplete?: boolean } | null;
        if (exitProblem("conflicts list", conflicts) !== null || cl?.ok !== true || cl.data?.hasConflicts !== false || cl.data.items?.length !== 0 || cl.journeyScanComplete !== true) return { ok: false, status: "FAIL", detail: `conflicts list after the merge: ${(conflicts.stderr || conflicts.stdout).trim().split("\n")[0]}` };
        const v = cand(b, "validate");
        if (exitProblem("validate", v) !== null) return { ok: false, status: "FAIL", detail: `validate after the merge: ${(v.stderr || v.stdout).trim().split("\n")[0]}` };
        return { ok: true, detail: `merged through the candidate protocol 6 driver (${v6.length} call), both edits present, no conflicts, validate clean` };
      }),
    },
    coexistence("team"),
    {
      name: "team: 1.16.0's team setup breaks the driver; the candidate refuses, repairs, then writes",
      kind: "candidate",
      run: body(async () => {
        const a = A("team");
        select(c.old);
        must("1.16.0 team setup", old(a, "team", "setup"));
        select(c.candidate);
        const jf = journeyFile(inv(a));
        const jid = idOf(inv(a), jf);
        const r = await refusal(a, "journey update after 1.16.0's setup", () => cand(a, "journey", "update", jid, "--notes", "blocked"), new RegExp(`${JOURNEY_NOT_READY.source}[\\s\\S]*storybloq-json-v6`));
        if (!r.ok) return r;
        const before = inv(a);
        const s1 = await write(a, "candidate team setup (repair)", () => cand(a, "team", "setup"), teamSetupExpect(before));
        if (!s1.ok) return s1;
        const w = await write(a, "journey update after the repair", () => cand(a, "journey", "update", jid, "--notes", "repaired"), { changes: [{ file: jf, fields: { notes: "repaired" } }] });
        return w.ok ? { ok: true, detail: "refused with the driver gap, nothing changed; repaired; the write then landed" } : w;
      }),
    },
  ];

  /**
   * The candidate's team setup: config changes only `team.mergeDriverVersion`
   * (team-setup.ts:398) and `team.minCliVersion` when the fence loop raises it
   * (:400-416); `.gitattributes` keeps every line and has the journey block
   * (:141-142) before the checkpoint block (:92-93); git config gains exactly
   * the protocol 6 registration.
   */
  function teamSetupExpect(before: Inventory): Expectation {
    const cfg = ".story/config.json";
    const team = (before.files[cfg]!.json as { team?: Record<string, unknown> }).team ?? {};
    return {
      changes: [{ file: cfg, fields: { team: (v: unknown) => {
        const t2 = (v ?? {}) as Record<string, unknown>;
        const why = teamConfigProblem(team, t2, candidateVersion);
        if (why !== null) setupWhy.push(why);
        return why === null;
      } } }],
      text: { ".story/.gitattributes": (b, after) => {
        for (const l of (b ?? "").split("\n").filter((x) => x.trim() !== "")) if (!after.includes(l)) return `.gitattributes lost the line ${JSON.stringify(l)}`;
        const jb = after.indexOf("# storybloq-journey-begin");
        const je = after.indexOf("# storybloq-journey-end");
        const cb = after.indexOf("# storybloq-checkpoint-begin");
        if (jb < 0 || je < jb) return ".gitattributes has no complete journey block";
        if (cb < 0) return ".gitattributes lost the checkpoint block";
        if (jb > cb) return "the journey block is not before the checkpoint block";
        return null;
      } },
      gitConfig: v6Expect(before),
    };
  }

  /** The protocol 6 registration exactly as team setup writes it (src/core/team-setup.ts:50-52, :70). */
  function v6Expect(_before: Inventory): Record<string, string> {
    return { "merge.storybloq-json-v6.driver": V6_CMD, "merge.storybloq-json-v6.name": "Storybloq JSON three-way merge (journeys)" };
  }

  function coexistence(k: string): Step {
    return {
      name: `${k}: the published 1.16.0 reads and writes the upgraded board and keeps the new keys`,
      kind: "candidate",
      run: body(async () => {
        const a = A(k);
        select(c.old);
        const before = inv(a);
        const s1 = old(a, "status");
        if (exitProblem("1.16.0 status", s1) !== null) return { ok: false, status: "FAIL", detail: `1.16.0 status on the upgraded board: ${(s1.stderr || s1.stdout).trim().split("\n")[0]}` };
        // A5: the read must leave every byte as it was.
        const afterRead = inventoryDiff(before, inv(a));
        if (afterRead.length > 0) return { ok: false, status: "FAIL", detail: `1.16.0 status changed the board: ${afterRead.join("; ")}` };
        const t4 = fileOf(before, "T-004");
        const u = await write(a, "1.16.0 ticket update T-004 --status inprogress", () => old(a, "ticket", "update", "T-004", "--status", "inprogress"), { changes: [{ file: t4, fields: { status: "inprogress", updatedDate: today(), displayId: legacyDisplayId("T-004") } }] });
        if (!u.ok) return u;
        const r = await write(a, "1.16.0 ruling create", () => old(a, "ruling", "create", "--text", "Old client ruling", "--attribution", "owner-direct", "--date", "2026-12-08", "--client-task-id", "release-gate-fixture"), {
          creates: [{ dir: ".story/rulings", count: 1, check: rulingCheck("Old client ruling", "2026-12-08", false) }],
        });
        if (!r.ok) return r;
        select(c.candidate);
        commitAll(a, "1.16.0 writes");
        return { ok: true, detail: "1.16.0 status, ticket update and ruling create; every other byte (journeys, fence, blocks) unchanged" };
      }),
    };
  }

  const ordinarySteps: Step[] = [
    readsAndWrites("ordinary"),
    {
      name: "ordinary: journey create succeeds off team mode",
      kind: "candidate",
      run: body(async () => {
        const a = A("ordinary");
        const o = await write(a, "journey create (no team mode)", journeyCreate(a, "Solo journey"), { creates: [{ dir: ".story/journeys", count: 1, check: journeyCheck("Solo journey") }] });
        if (o.ok) commitAll(a, "solo journey");
        return o;
      }),
    },
    coexistence("ordinary"),
  ];

  const mcp = (cwd: string, tool: string, args: Record<string, unknown>): McpOutcome => mcpCall(s, env, c.candidate, cwd, tool, args, t);
  return {
    prereq: () => {
      if (!existsSync(c.old)) return `the 1.16.0 CLI ${c.old} does not exist`;
      if (!existsSync(c.candidate)) return `the candidate's installed CLI ${c.candidate} does not exist`;
      const id = sb1160Identity(old(s.root, "--version"), old(s.root, "merge-driver", "--protocol", "6", "--capabilities"));
      if (id !== null) return id;
      // Journeys need a candidate at or above the journey minimum (journey-write.ts:35): R16 runs on the BUMPED candidate.
      const v = cand(s.root, "--version");
      const cv = v.stdout.trim().split("\n").at(-1) ?? "";
      candidateVersion = cv;
      if (exitProblem("candidate --version", v) !== null || !/^\d+\.\d+\.\d+/.test(cv)) return "the candidate's --version did not complete";
      const [ma, mi] = cv.split(".").map(Number);
      if (ma! < 1 || (ma === 1 && mi! < 20)) return `the candidate reports ${cv}, below the journey minimum 1.20.0 (R16 runs on the bumped candidate)`;
      return null;
    },
    steps: (k) => [build(k), ...(k === "team" ? teamSteps : ordinarySteps)],
  };
}

/**
 * For the live test row: HEAD of `repoRoot` cloned into the scenario, its
 * version set to `version`, built with `nodeModules`, packed and installed
 * offline as R11 does. Every git and npm call runs inside the scenario.
 * Returns the installed CLI, or why it could not be made (a prerequisite).
 */
export async function bumpedCandidate(s: Scenario, repoRoot: string, nodeModules: string, version: string): Promise<{ cli: string } | { error: string }> {
  const { installTarball, packCandidate, runNpm, seedNpmCache } = await import("./artifact.js");
  const { symlinkSync } = await import("node:fs");
  const shim = join(s.root, "build-shim");
  mkdirSync(shim, { recursive: true });
  const env = scenarioEnv(s, { shimDir: shim });
  const clone = join(s.root, "candidate");
  const g = runInScenarioEnv(s, env, GIT, ["clone", "-q", "--local", "--no-hardlinks", repoRoot, clone], { cwd: s.root, node: false, timeoutMs: 300_000 });
  if (g.status !== 0 || g.error) return { error: `clone: ${String(g.stderr).trim()}` };
  const pkgDir = join(clone, "storybloq");
  symlinkSync(nodeModules, join(pkgDir, "node_modules"));
  const pj = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8")) as Record<string, unknown>;
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ ...pj, version }, null, 2) + "\n");
  const b = runNpm(s, ["run", "build"], pkgDir);
  if (b.status !== 0 || b.error) return { error: `build: ${b.stderr.slice(-400)}` };
  const seed = seedNpmCache(s);
  if (!seed.ok) return { error: `npm cache: ${seed.detail.join("; ")}` };
  const pack = packCandidate(s, pkgDir, { name: "@storybloq/storybloq", version });
  if (!pack.ok || !pack.tarball) return { error: `pack: ${pack.detail.join("; ")}` };
  const inst = installTarball(s, pack.tarball, "@storybloq/storybloq", version);
  if (!inst.ok || !inst.root) return { error: `install: ${inst.detail.join("; ")}` };
  return { cli: join(inst.root, "dist", "cli.js") };
}

/**
 * One MCP tools/call against the server, synchronously from the caller's view
 * (a child node script drives the exchange and prints the outcome as JSON).
 */
export function mcpCall(s: Scenario, env: Readonly<Record<string, string>>, cli: string, cwd: string, tool: string, args: Record<string, unknown>, timeoutMs: number): McpOutcome {
  const driver = join(s.root, "mcp-call.mjs");
  if (!existsSync(driver)) writeFileSync(driver, MCP_DRIVER);
  const r = runInScenarioEnv(s, env, driver, [cli, tool, JSON.stringify(args)], { cwd, timeoutMs });
  if (r.status === null || r.error) return { kind: "transport", reason: `the MCP driver did not exit${r.error ? `: ${r.error.message}` : ""}` };
  try {
    return JSON.parse(String(r.stdout).trim().split("\n").at(-1) ?? "") as McpOutcome;
  } catch {
    return { kind: "transport", reason: `no outcome from the MCP driver (exit ${r.status}): ${String(r.stderr).trim().split("\n").at(-1) ?? ""}` };
  }
}

const MCP_DRIVER = `import { spawn } from "node:child_process";
const [cli, tool, argsJson] = process.argv.slice(2);
const child = spawn(process.execPath, [cli, "--mcp"], { cwd: process.cwd(), env: process.env, stdio: ["pipe", "pipe", "pipe"] });
let out = "", err = "", done = false;
const finish = (o) => { if (done) return; done = true; clearTimeout(timer); process.stdout.write(JSON.stringify(o) + "\\n"); child.stdin.end(); child.kill(); };
const timer = setTimeout(() => finish({ kind: "transport", reason: "no tools/call answer within 60 s: " + err.trim().split("\\n").slice(-1)[0] }), 60000);
child.stderr.on("data", (d) => (err += d));
child.on("error", (e) => finish({ kind: "transport", reason: "spawn: " + e.message }));
child.on("exit", (code) => finish({ kind: "transport", reason: "the server exited (" + code + ") before answering" }));
child.stdout.on("data", (d) => {
  out += d;
  let nl;
  while ((nl = out.indexOf("\\n")) >= 0) {
    const line = out.slice(0, nl); out = out.slice(nl + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id === 2) {
      if (m.error) finish({ kind: "response", isError: true, text: String(m.error.message ?? "") });
      else finish({ kind: "response", isError: m.result?.isError === true, text: (m.result?.content ?? []).map((c) => c.text ?? "").join("\\n") });
    }
  }
});
for (const m of [
  { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "release-gate", version: "1" } } },
  { jsonrpc: "2.0", method: "notifications/initialized" },
  { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: JSON.parse(argsJson) } },
]) child.stdin.write(JSON.stringify(m) + "\\n");
`;

export { spawn as _spawnForTests };
