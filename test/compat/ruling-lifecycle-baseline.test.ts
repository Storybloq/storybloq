/**
 * T-567 commit 7, mixed versions (plan section 8).
 *
 * V1: the 1.15.x pins on a board carrying every T-567 field validate it, and a
 * strict update of a cited ticket leaves every ruling file byte-equal.
 *
 * BL1 to BL3 run the lifecycle-capable baseline: published 1.16.0, the newest
 * pinned CLI with the ruling lifecycle and none of T-567's fields. It is a fixed
 * version, not latestPublished, which moves past T-567 once T-567 ships.
 * BL1: on a board the new CLI wrote, the baseline proposes, accepts and
 * supersedes; every new field survives, and the new reader recognises the
 * baseline's acceptances, including its acceptance of the new code's proposal
 * (reviewedCandidates and unrelatedTo unchanged). BL2: the baseline writes a proposal and an accepted
 * ruling, the new CLI accepts the one (no reviewedCandidates, so only the
 * graph runs) and supersedes the other, and the baseline validates the
 * result. BL3: the baseline validates a board with ended, date-expired and
 * extending rulings. Boards run with team mode off, as every compat row does:
 * no row lowers the fence to let an old binary write.
 */
import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { handleTicketCreate } from "../../src/cli/commands/ticket.js";
import {
  handleRulingAccept,
  handleRulingComplete,
  handleRulingCreate,
  handleRulingPropose,
  handleRulingSupersede,
} from "../../src/cli/commands/ruling.js";
import { loadRulingsSafe } from "../../src/core/ruling-loader.js";
import { classifyLifecycle, payloadDigest } from "../../src/core/ruling-lifecycle.js";
import { OLD_DISTS, requireOldDists } from "./old-dists.js";

const pins = requireOldDists(OLD_DISTS.map((d) => d.version));
const LIFECYCLE_BASELINE = "1.16.0";
const baselinePin = requireOldDists([LIFECYCLE_BASELINE]);
const baseline = { bin: baselinePin.dists[0]?.bin ?? null, skip: baselinePin.skip };

const WHO = { attribution: "owner-direct", date: "2026-11-12", clientTaskId: "t567-compat" };
const TEXT = "Keep every log line free of customer ids, always";
const NEW_KEYS = ["extends", "unrelatedTo", "reviewedCandidates", "ending", "expiresOn", "expiresWhen"] as const;

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function temp(): string {
  const d = mkdtempSync(join(tmpdir(), "t567-compat-"));
  dirs.push(d);
  return d;
}

function run(bin: string, cwd: string, ...args: string[]) {
  const home = join(cwd, ".home");
  mkdirSync(home, { recursive: true });
  return spawnSync(bin, args, {
    cwd,
    encoding: "utf-8",
    timeout: 60_000,
    env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, GIT_CONFIG_GLOBAL: join(home, "gitconfig"), GIT_CONFIG_NOSYSTEM: "1", NO_UPDATE_NOTIFIER: "1" },
  });
}

function ok(r: ReturnType<typeof run>): Record<string, unknown> {
  expect(r.status, r.stdout + r.stderr).toBe(0);
  return JSON.parse(r.stdout).data as Record<string, unknown>;
}

function rulingFiles(root: string): Record<string, string> {
  const dir = join(root, ".story", "rulings");
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) out[f] = readFileSync(join(dir, f), "utf-8");
  return out;
}

function newKeys(raw: string): Record<string, unknown> {
  const r = JSON.parse(raw) as Record<string, unknown>;
  return Object.fromEntries(NEW_KEYS.filter((k) => k in r).map((k) => [k, r[k]]));
}

async function board(): Promise<{ root: string; ticket: string }> {
  const root = temp();
  await initProject(root, { name: "t567compat" });
  const t = await handleTicketCreate({ title: "An item", type: "task", phase: null, description: "", blockedBy: [], parentTicket: null }, "json", root);
  const data = JSON.parse(t.output).data as { id: string; displayId?: string };
  return { root, ticket: data.displayId ?? data.id };
}

async function create(root: string, args: Record<string, unknown>): Promise<string> {
  const out = await handleRulingCreate({ ...WHO, text: TEXT, scopeTags: [], ...args } as Parameters<typeof handleRulingCreate>[0], "json", root);
  return (JSON.parse(out.output).data as { id: string }).id;
}

/**
 * A board the new CLI wrote, carrying every T-567 field: extends, unrelatedTo,
 * reviewedCandidates (a gated proposal), a recorded ending, and an
 * expiresOn/expiresWhen pair set by hand (no command writes them; neither is
 * in the digest, so the record stays accepted).
 */
async function newFieldsBoard() {
  const { root, ticket } = await board();
  const a = await create(root, { scopeTags: ["logs", "privacy"], cites: [ticket], unrelated: true });
  const b = await create(root, { scopeTags: ["logs", "privacy"], cites: [ticket], extends: [a] });
  const c = await create(root, { scopeTags: ["logs", "privacy"], unrelated: true });
  const p = await handleRulingPropose({ ...WHO, text: TEXT, scopeTags: ["logs", "privacy"], proposedFor: [ticket], unrelated: true }, "json", root);
  const pid = (JSON.parse(p.output).data as { id: string }).id;
  const e = await create(root, { scopeTags: ["ops"], unrelated: true });
  await handleRulingComplete(e, { reason: "the migration is done", clientTaskId: WHO.clientTaskId }, "json", root);
  const x = await create(root, { scopeTags: ["release"], unrelated: true });
  const xPath = join(root, ".story", "rulings", `${x}.json`);
  writeFileSync(xPath, JSON.stringify({ ...JSON.parse(readFileSync(xPath, "utf-8")), expiresOn: "2026-01-01", expiresWhen: "the 1.16 release ships" }, null, 2) + "\n");

  const files = rulingFiles(root);
  const keys = Object.values(files).map(newKeys);
  // Every new field is on the board before any old binary touches it.
  for (const k of NEW_KEYS) expect(keys.some((r) => k in r), k).toBe(true);
  return { root, ticket, ids: { a, b, c, pid, e, x }, files };
}

describe.skipIf(pins.skip !== null)(`V1: the 1.15.x pins on a board with the T-567 fields${pins.skip ? ` (${pins.skip})` : ""}`, () => {
  it.each(pins.dists.map((d) => [d.version, d.bin]))("%s validates it, and a strict update of a cited ticket leaves every ruling byte-equal", async (version, bin) => {
    const { root, ticket, files } = await newFieldsBoard();
    expect(ok(run(bin, root, "validate", "--format", "json"))).toMatchObject({ valid: true, errorCount: 0 });
    const ticketFile = readdirSync(join(root, ".story", "tickets")).find((f) => f.endsWith(".json"))!;
    const before = JSON.parse(readFileSync(join(root, ".story", "tickets", ticketFile), "utf-8")) as { citesRulings: string[] };
    ok(run(bin, root, "ticket", "update", ticket, "--title", `retitled by ${version}`, "--format", "json"));
    const after = JSON.parse(readFileSync(join(root, ".story", "tickets", ticketFile), "utf-8")) as { title: string; citesRulings: string[] };
    expect(after.title).toBe(`retitled by ${version}`);
    expect(after.citesRulings).toEqual(before.citesRulings);
    expect(rulingFiles(root)).toEqual(files);
  });
});

describe.skipIf(baseline.skip !== null)(`BL1 to BL3: the lifecycle baseline${baseline.skip ? ` (${baseline.skip})` : ""}`, () => {
  const bin = baseline.bin!;

  it("BL1: the baseline proposes, accepts and supersedes on a new board; every new field survives and its acceptances are recognised", async () => {
    const { root, ticket, ids, files } = await newFieldsBoard();
    const proposed = ok(run(bin, root, "ruling", "propose", "--text", TEXT, "--attribution", "owner-direct", "--date", WHO.date, "--scope-tag", "ui", "--for", ticket, "--client-task-id", "bl1", "--format", "json"));
    const accepted = ok(run(bin, root, "ruling", "accept", String(proposed.id), "--revision", String(proposed.revision), "--attribution", "owner-direct", "--date", WHO.date, "--client-task-id", "bl1", "--format", "json"));
    expect(accepted.id).toBe(proposed.id);
    const successor = ok(run(bin, root, "ruling", "supersede", ids.b, "--text", `${TEXT}, and in traces too`, "--attribution", "owner-direct", "--date", WHO.date, "--client-task-id", "bl1", "--format", "json"));
    // The new code's proposal carries reviewedCandidates and unrelatedTo; the baseline accepts it on its own reviewed digest.
    const pidBefore = newKeys(files[`${ids.pid}.json`]!);
    expect(Object.keys(pidBefore).sort()).toEqual(["reviewedCandidates", "unrelatedTo"]);
    const reviewed = ok(run(bin, root, "ruling", "get", ids.pid, "--format", "json"));
    const pidAccepted = ok(run(bin, root, "ruling", "accept", ids.pid, "--revision", String(reviewed.revision), "--attribution", "owner-direct", "--date", WHO.date, "--client-task-id", "bl1", "--format", "json"));
    expect(pidAccepted.id).toBe(ids.pid);

    const now = rulingFiles(root);
    for (const [name, raw] of Object.entries(files)) expect(newKeys(now[name]!), name).toEqual(newKeys(raw));
    // A file the baseline did not rewrite is byte-equal.
    const touched = new Set([`${String(proposed.id)}.json`, `${String(successor.id)}.json`, `${ids.b}.json`, `${ids.pid}.json`]);
    for (const [name, raw] of Object.entries(files)) if (!touched.has(name)) expect(now[name], name).toBe(raw);

    const loaded = loadRulingsSafe(root).rulings;
    expect(now[`${ids.pid}.json`], "the baseline rewrote the new proposal").not.toBe(files[`${ids.pid}.json`]);
    for (const id of [String(proposed.id), String(successor.id), ids.pid]) {
      expect(classifyLifecycle(loaded.find((r) => r.id === id)!).lifecycle, id).toBe("accepted");
    }
  });

  it("BL2: the new CLI accepts the baseline's proposal and supersedes its ruling; the baseline validates the result", async () => {
    const { root, ticket } = await board();
    const proposed = ok(run(bin, root, "ruling", "propose", "--text", TEXT, "--attribution", "owner-direct", "--date", WHO.date, "--scope-tag", "ui", "--scope-tag", "copy", "--for", ticket, "--client-task-id", "bl2", "--format", "json"));
    const created = ok(run(bin, root, "ruling", "create", "--text", TEXT, "--attribution", "owner-direct", "--date", WHO.date, "--scope-tag", "ops", "--scope-tag", "deploy", "--client-task-id", "bl2", "--format", "json"));
    const pid = String(proposed.id);
    expect(loadRulingsSafe(root).rulings.find((r) => r.id === pid)!.reviewedCandidates).toBeUndefined();

    const revision = payloadDigest(loadRulingsSafe(root).rulings.find((r) => r.id === pid)!);
    const acc = await handleRulingAccept(pid, { revision, attribution: "owner-direct", date: WHO.date, clientTaskId: WHO.clientTaskId }, "json", root);
    expect(JSON.parse(acc.output).data.id).toBe(pid);
    const sup = await handleRulingSupersede(String(created.id), { ...WHO, text: `${TEXT}, in deploy logs too`, scopeTags: ["ops", "deploy"] }, "json", root);
    const sid = (JSON.parse(sup.output).data as { id: string }).id;
    expect(loadRulingsSafe(root).rulings.find((r) => r.id === sid)!.supersedes).toBe(String(created.id));

    expect(ok(run(bin, root, "validate", "--format", "json"))).toMatchObject({ valid: true, errorCount: 0 });
  });

  it("BL3: the baseline validates a board with ended, date-expired and extending rulings", async () => {
    const { root, ids } = await newFieldsBoard();
    const rulings = loadRulingsSafe(root).rulings;
    expect(rulings.find((r) => r.id === ids.e)!.ending?.kind).toBe("spent");
    expect(rulings.find((r) => r.id === ids.x)!.expiresOn).toBe("2026-01-01");
    expect(rulings.find((r) => r.id === ids.b)!.extends).toEqual([ids.a]);
    expect(ok(run(bin, root, "validate", "--format", "json"))).toMatchObject({ valid: true, errorCount: 0 });
  });
});
