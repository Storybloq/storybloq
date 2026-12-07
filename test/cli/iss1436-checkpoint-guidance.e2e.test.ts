/**
 * ISS-1436 commit 1, CLI surface: `checkpoint create|attach|change` take
 * --recommendation, --default-on-silence and --due; `checkpoint change` takes
 * --clear-recommendation, --clear-default-on-silence and --clear-due, and
 * refuses a value and its clear together. Runs the built CLI.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { E2ECliFixture, runE2ECli } from "../helpers/e2e-cli.js";

let fixture: E2ECliFixture;
const dirs: string[] = [];
beforeAll(async () => { fixture = await E2ECliFixture.create(); });
afterAll(async () => { await fixture.cleanup(); });
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  return new Promise<void>((resolve) => setImmediate(resolve));
});

function run(cwd: string, ...args: string[]): { code: number; out: string } {
  const result = runE2ECli(fixture, args, { cwd });
  return { code: result.status ?? 1, out: result.stdout };
}

function checkpointsProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "iss1436-cli-"));
  dirs.push(dir);
  expect(run(dir, "init", "--name", "iss1436").code).toBe(0);
  const enabled = run(dir, "checkpoint", "enable");
  expect(enabled.code, enabled.out).toBe(0);
  return dir;
}

function checkpointOnDisk(dir: string, id: string): Record<string, unknown> {
  const tickets = join(dir, ".story", "tickets");
  for (const f of readdirSync(tickets)) {
    const t = JSON.parse(readFileSync(join(tickets, f), "utf-8")) as Record<string, unknown>;
    if ((t.displayId ?? t.id) === id) return t.ownerCheckpoint as Record<string, unknown>;
  }
  throw new Error(`${id} not found`);
}

type State = { generation: number; revision: number; digest: string };
const expectedArgs = (e: State) => ["--generation", String(e.generation), "--revision", String(e.revision), "--digest", e.digest];

describe("ISS-1436: guidance flags on the checkpoint commands", () => {
  it("C1: create stores the three flags; change keeps omitted ones, clears named ones, and refuses a value with its clear", () => {
    const dir = checkpointsProject();
    const created = run(dir, "checkpoint", "create", "--title", "Pick a store", "--owner", "owner", "--kind", "decision",
      "--question", "sqlite or pg?", "--recommendation", "sqlite", "--default-on-silence", "sqlite", "--due", "2099-01-02T03:04:05+01:00", "--format", "json");
    expect(created.code, created.out).toBe(0);
    const { id, expected } = (JSON.parse(created.out) as { data: { id: string; expected: State } }).data;
    expect(checkpointOnDisk(dir, id)).toMatchObject({ recommendation: "sqlite", defaultOnSilence: "sqlite", dueAt: "2099-01-02T02:04:05.000Z" });

    const both = run(dir, "checkpoint", "change", id, ...expectedArgs(expected), "--kind", "decision", "--question", "sqlite or pg?",
      "--due", "2099-02-01T00:00:00Z", "--clear-due", "--format", "json");
    expect(both.code).not.toBe(0);
    expect(both.out).toContain("Give --due or --clear-due, not both");
    expect(checkpointOnDisk(dir, id).dueAt).toBe("2099-01-02T02:04:05.000Z");

    const changed = run(dir, "checkpoint", "change", id, ...expectedArgs(expected), "--kind", "decision", "--question", "sqlite or pg?",
      "--clear-recommendation", "--format", "json");
    expect(changed.code, changed.out).toBe(0);
    const cp = checkpointOnDisk(dir, id);
    expect("recommendation" in cp).toBe(false);
    expect(cp).toMatchObject({ defaultOnSilence: "sqlite", dueAt: "2099-01-02T02:04:05.000Z" });
  });

  it("C2: a due date without an offset is refused by name, and nothing is written", () => {
    const dir = checkpointsProject();
    const r = run(dir, "checkpoint", "create", "--title", "Pick a store", "--owner", "owner", "--kind", "decision",
      "--question", "sqlite or pg?", "--due", "2099-01-02T03:04:05", "--format", "json");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("explicit offset");
    expect(readdirSync(join(dir, ".story", "tickets"))).toEqual([]);
  });

  it("C3: resolve --by-default is wired: before the due date it is not_due, with --response it is refused, and without either it asks for one; nothing is written", () => {
    const dir = checkpointsProject();
    const created = run(dir, "checkpoint", "create", "--title", "Pick a store", "--owner", "owner", "--kind", "decision",
      "--question", "sqlite or pg?", "--default-on-silence", "sqlite", "--due", "2099-01-02T03:04:05Z", "--format", "json");
    expect(created.code, created.out).toBe(0);
    const { id, expected } = (JSON.parse(created.out) as { data: { id: string; expected: State } }).data;
    const before = JSON.stringify(checkpointOnDisk(dir, id));
    for (const [extra, text] of [
      [["--by-default"], "not_due: "],
      [["--by-default", "--response", "pg"], "by_default_takes_no_response: "],
      [[], "resolve_needs_response_or_default: "],
    ] as const) {
      const r = run(dir, "checkpoint", "resolve", id, ...expectedArgs(expected), ...extra, "--format", "json");
      expect(r.code, r.out).not.toBe(0);
      expect(r.out).toContain(text);
    }
    expect(JSON.stringify(checkpointOnDisk(dir, id))).toBe(before);
  });

  it("C4: waiting is wired: text in owner language and JSON with the same summary", () => {
    const dir = checkpointsProject();
    const made = run(dir, "checkpoint", "create", "--title", "Ship decision", "--owner", "owner", "--kind", "decision", "--question", "Ship it?", "--recommendation", "Yes", "--default-on-silence", "Ship", "--due", "2099-01-01T00:00:00Z");
    expect(made.code, made.out).toBe(0);
    const text = run(dir, "waiting");
    expect(text.code, text.out).toBe(0);
    expect(text.out).toContain("Waiting on the owner (1), oldest first:");
    expect(text.out).toContain("  Recommended: Yes");
    expect(text.out).toContain("  If no answer: Ship");
    expect(text.out).toMatch(/\n  Due: 2099-01-01T00:00:00(\.000)?Z\n/);
    const json = run(dir, "waiting", "--format", "json");
    expect(json.code, json.out).toBe(0);
    const w = (JSON.parse(json.out) as { data: { waiting: Array<Record<string, unknown>> } }).data.waiting;
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ title: "Ship decision", recommendation: "Yes", defaultOnSilence: "Ship", state: "pending" });
    }, 60_000);

});
