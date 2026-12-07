/**
 * T-568 first slice: ownerLine and goalDate (S1) and `state render --role owner` (V).
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initProject } from "../../src/core/init.js";
import { loadProject } from "../../src/core/project-loader.js";
import { validateProject } from "../../src/core/validation.js";
import { handleTicketUpdate } from "../../src/cli/commands/ticket.js";
import { handlePhaseRename } from "../../src/cli/commands/phase.js";
import { handleCheckpointCreate, handleCheckpointEnable } from "../../src/cli/commands/checkpoint.js";
import { handleStateRender, STATE_TEXT } from "../../src/cli/commands/state.js";
import { OWNER_FIELD_TEXT, REF_PLACEHOLDER, goalDateProblem, ownerLineProblem } from "../../src/core/owner-fields.js";
import { OWNER_PAGE_CAP_BYTES, OWNER_VIEW_TEXT, renderOwnerView } from "../../src/core/owner-view.js";
import { makeTicket } from "./test-factories.js";
import { LANDING_TEXT } from "../../src/core/owner-landing.js";

/** The placeholder as it appears on the page: Markdown-escaped by the shared formatter. */
const P = REF_PLACEHOLDER.replace(/[[\]]/g, "\\$&");
const roots: string[] = [];
afterEach(async () => { for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }); });

const ticketFile = (root: string, id: string) => join(root, ".story", "tickets", `${id}.json`);
async function rawTicket(root: string, id: string, extra: Record<string, unknown> = {}): Promise<void> {
  await writeFile(ticketFile(root, id), JSON.stringify({ ...makeTicket({ id, phase: null }), ...extra }, null, 2) + "\n");
}
async function roadmap(root: string, mutate: (r: { phases: Record<string, unknown>[] }) => void): Promise<void> {
  const p = join(root, ".story", "roadmap.json");
  const r = JSON.parse(await readFile(p, "utf-8"));
  mutate(r);
  await writeFile(p, JSON.stringify(r, null, 2) + "\n");
}
async function board(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "t568-"));
  roots.push(root);
  await initProject(root, { name: "t" } as never);
  await roadmap(root, (r) => { r.phases = [{ id: "p1", label: "PHASE 1", name: "Launch T-12 for the clinic", description: "d" }]; });
  await rawTicket(root, "T-001", { title: "Umbrella", phase: "p1" });
  await rawTicket(root, "T-002", { title: "Child", phase: "p1", parentTicket: "T-001", status: "inprogress" });
  return root;
}
async function view(root: string, now = new Date(2026, 11, 7, 9, 30, 0)) {
  const { state, warnings } = await loadProject(root);
  return renderOwnerView({ state, warnings, now });
}
const stored = async (root: string, id: string) => JSON.parse(await readFile(ticketFile(root, id), "utf-8"));

describe("T-568 S1: ownerLine", () => {
  it("is set, kept by an unrelated update, and cleared", async () => {
    const root = await board();
    await handleTicketUpdate("T-001", { ownerLine: "Patients can book a visit from the phone" }, "md", root);
    expect((await stored(root, "T-001")).ownerLine).toBe("Patients can book a visit from the phone");
    await handleTicketUpdate("T-001", { title: "Umbrella renamed" }, "md", root);
    expect((await stored(root, "T-001")).ownerLine).toBe("Patients can book a visit from the phone");
    await handleTicketUpdate("T-001", { ownerLine: "" }, "md", root);
    expect("ownerLine" in (await stored(root, "T-001"))).toBe(false);
  });
  it("refuses an id, a hash id, a socket, an em dash, more than one line, whitespace only, and over 200 bytes", async () => {
    const root = await board();
    for (const bad of ["Ship T-12 first", "see i-0123456789abcdef", "ping uds:/tmp/x.sock", "a \u2014 b", "one\ntwo", "   ", "x".repeat(201)]) {
      await expect(handleTicketUpdate("T-001", { ownerLine: bad }, "md", root)).rejects.toThrow(/--owner-line refused/);
    }
    expect(ownerLineProblem("y".repeat(200))).toBeNull();
  });
});

describe("T-568 S1: goalDate", () => {
  it("is set, kept by an unrelated rename, cleared; only real calendar dates", async () => {
    const root = await board();
    await handlePhaseRename("p1", { goalDate: "2028-02-29" }, "md", root);
    await handlePhaseRename("p1", { label: "PHASE ONE" }, "md", root);
    const r = JSON.parse(await readFile(join(root, ".story", "roadmap.json"), "utf-8"));
    expect(r.phases[0].goalDate).toBe("2028-02-29");
    for (const bad of ["2027-02-29", "2027-13-01", "2027-1-01", "tomorrow"]) {
      await expect(handlePhaseRename("p1", { goalDate: bad }, "md", root)).rejects.toThrow(/--goal-date refused/);
    }
    await handlePhaseRename("p1", { goalDate: "" }, "md", root);
    expect("goalDate" in JSON.parse(await readFile(join(root, ".story", "roadmap.json"), "utf-8")).phases[0]).toBe(false);
    expect(goalDateProblem("2027-02-28")).toBeNull();
  });
});

describe("T-568 S1: malformed stored values", () => {
  for (const [label, value] of [["a number", 42], ["whitespace only", "  "], ["an em dash", "a \u2014 b"], ["over the cap", "z".repeat(300)], ["an id", "Ship T-9"], ["two lines", "a\nb"]] as const) {
    it(`a stored ownerLine that is ${label} loads, warns in validate, and reads as unreadable, never raw`, async () => {
      const root = await board();
      await rawTicket(root, "T-001", { title: "Umbrella", phase: "p1", ownerLine: value });
      const { state } = await loadProject(root);
      const codes = validateProject(state).findings.map((f) => f.code);
      expect(codes).toContain("unreadable_owner_line");
      const md = (await view(root)).markdown;
      expect(md).toContain(OWNER_FIELD_TEXT.ownerLineUnreadable);
      if (typeof value === "string" && value.trim() !== "") expect(md).not.toContain(value.slice(0, 20));
    });
  }
  it("a stored goalDate that is not a calendar date warns and reads as unreadable", async () => {
    const root = await board();
    await roadmap(root, (r) => { r.phases[0]!.goalDate = "2027-02-29"; });
    const { state } = await loadProject(root);
    expect(validateProject(state).findings.map((f) => f.code)).toContain("unreadable_goal_date");
    expect((await view(root)).markdown).toContain(OWNER_FIELD_TEXT.goalDateUnreadable);
  });
});

describe("T-568 V: the owner view", () => {
  async function withCheckpoint(defaultOnSilence = "We ship on Friday with the current build.") {
    const root = await board();
    await handleTicketUpdate("T-001", { ownerLine: "Patients can book a visit from the phone" }, "md", root);
    await handlePhaseRename("p1", { goalDate: "2027-01-15" }, "md", root);
    await handleCheckpointEnable("md", root);
    await handleCheckpointCreate({ title: "Decide", owner: "owner", kind: "decision", question: "Ship T-2 before ISS-3 lands?", recommendation: "Yes, ship T-2 now", defaultOnSilence } as never, "md", root);
    return root;
  }
  it("renders phases, paths, questions and counts; ids in stored prose become a placeholder, the page is not refused", async () => {
    const root = await withCheckpoint();
    const { markdown, json } = await view(root);
    expect(markdown).toContain("- PHASE 1: inprogress, 2027-01-15");
    expect(markdown).toContain(`> Name: Launch ${P} for the clinic`);
    expect(markdown).toContain("> Path: Patients can book a visit from the phone");
    expect(markdown).toContain(`> Question: Ship ${P} before ${P} lands?`);
    expect(markdown).toContain("> Recommendation: Yes, ship");
    expect(markdown).toContain("> If you do not answer: We ship on Friday");
    // ISS-1433 S1 (L11): a caller that passes no landing read renders unknown "not computed", never zero.
    expect(markdown).toContain("Landing: unknown (not computed)");
    expect(markdown).toContain(LANDING_TEXT.qualification);
    expect(markdown).not.toMatch(/\b(?:T|ISS)-\d+\b/);
    expect(markdown).not.toMatch(/proven/i);
    expect(markdown).not.toContain("\u2014");
    expect(markdown).toContain("Generated: 2026-12-07T09:30:00");
    expect(markdown).toContain(OWNER_VIEW_TEXT.snapshot);
    expect(markdown).toContain(OWNER_VIEW_TEXT.quotedData);
    expect(json).toMatchObject({ snapshot: true, schema: "storybloq-owner-view/v2", landing: { basis: null, unknown: "not computed", openLandedOrReleased: { unknown: "not computed" } }, generatedAt: expect.stringMatching(/^2026-12-07T09:30:00[+-]\d\d:\d\d$/) });
    const q = json.queries as Record<string, number>;
    expect(markdown).toContain(`- Open tickets: ${q["tickets.open"]}`);
    expect(markdown).toContain(`- Questions waiting on you: ${q["checkpoints.pending"]}`);
    expect(q["checkpoints.pending"]).toBe(1);
    expect(q["umbrellas.count"]).toBe(1);
  });
  it("a default whose qualifier lies past the cap shows the truncation mark; an oversized phase name too", async () => {
    const root = await withCheckpoint(`${"We wait. ".repeat(30)}unless the clinic objects`);
    await roadmap(root, (r) => { r.phases[0]!.name = "N".repeat(500); });
    const md = (await view(root)).markdown;
    expect(md).toMatch(/> If you do not answer: (We wait\. )+.*\.\.\. \(truncated\)/);
    expect(md).not.toContain("unless the clinic objects");
    expect(md).toMatch(/> Name: N+\.\.\. \(truncated\)/);
  });
  it("loader warnings mark the affected counts partial", async () => {
    const root = await board();
    const { state } = await loadProject(root);
    const md = renderOwnerView({ state, warnings: [{ file: ".story/tickets/T-009.json" }], now: new Date() }).markdown;
    expect(md).toMatch(/- Open tickets: \d+ \(partial \(1 file\(s\) unreadable\)\)/);
    expect(md).toMatch(/^Generated: .* \| partial$/m);
    expect(md).not.toMatch(/- Open issues: \d+ \(partial/);
  });
  it("the page stays inside its byte cap and says how many items were cut", async () => {
    const root = await board();
    for (let i = 10; i < 600; i++) {
      await rawTicket(root, `T-${i}`, { title: "U", phase: "p1", ownerLine: `Path number ${"word ".repeat(36)}` });
      await rawTicket(root, `T-${i + 1000}`, { title: "C", phase: "p1", parentTicket: `T-${i}` });
    }
    const md = (await view(root)).markdown;
    expect(Buffer.byteLength(md, "utf-8")).toBeLessThanOrEqual(OWNER_PAGE_CAP_BYTES);
    expect(md).toMatch(/- \d+ more paths not shown \(page size limit\)/);
   }, 60_000);
});

describe("T-568 V: state render", () => {
  it("prints the page and writes owner.md and owner.json 0600 under .story/cache/state; a hand edit is replaced, never read", async () => {
    const root = await board();
    const r1 = await handleStateRender(root, "owner", "md");
    expect(r1.exitCode).toBe(0);
    const md = join(root, ".story", "cache", "state", "owner.md");
    expect((await stat(md)).mode & 0o777).toBe(0o600);
    expect((await stat(join(root, ".story", "cache", "state", "owner.json"))).mode & 0o777).toBe(0o600);
    await writeFile(md, "HAND-EDIT-MARKER\n");
    const r2 = await handleStateRender(root, "owner", "md");
    expect(r2.output).not.toContain("HAND-EDIT-MARKER");
    expect(await readFile(md, "utf-8")).not.toContain("HAND-EDIT-MARKER");
    expect(await readFile(join(root, ".story", "cache", ".gitignore"), "utf-8")).toBe("*\n");
  });
  it("a failed refresh still prints the page and says the cached snapshot may be older", async () => {
    const root = await board();
    await mkdir(join(root, ".story", "cache"), { recursive: true });
    const elsewhere = await mkdtemp(join(tmpdir(), "t568-out-"));
    roots.push(elsewhere);
    await symlink(elsewhere, join(root, ".story", "cache", "state"));
    const r = await handleStateRender(root, "owner", "md");
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain(OWNER_VIEW_TEXT.title);
    expect(r.output).toMatch(/may be OLDER than the page above/);
  });
  it("only the owner role renders", async () => {
    const root = await board();
    const r = await handleStateRender(root, "resume", "md");
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toContain(STATE_TEXT.roleRefused("resume"));
  });
});

// --- Code review X1 to X5 ---

describe("T-568 X1: --format json stays one parseable document", () => {
  it("after a failed Markdown cache write and after a failed sidecar write", async () => {
    const root = await board();
    await mkdir(join(root, ".story", "cache"), { recursive: true });
    const elsewhere = await mkdtemp(join(tmpdir(), "t568-x1-"));
    roots.push(elsewhere);
    await symlink(elsewhere, join(root, ".story", "cache", "state"));
    const r1 = await handleStateRender(root, "owner", "json");
    const j1 = JSON.parse(r1.output);
    expect(j1.cacheWarnings).toHaveLength(1);
    expect(j1.cacheWarnings[0]).toMatch(/may be OLDER/);
    const root2 = await board();
    const { rename } = await import("node:fs/promises");
    const r2 = await handleStateRender(root2, "owner", "json", new Date(), {
      rename: async (a, b) => { if (b.endsWith("owner.json")) throw new Error("EXDEV"); await rename(a, b); },
    });
    const j2 = JSON.parse(r2.output);
    expect(j2.cacheWarnings[0]).toMatch(/sidecar was not updated/);
    expect(JSON.parse((await handleStateRender(await board(), "owner", "json")).output).cacheWarnings).toEqual([]);
  });
});

describe("T-568 X2: the repository's own display-id grammar", () => {
  it("a suffixed id T-001a is refused on write, replaced in stored prose, and caught by the invariant scan", async () => {
    const root = await board();
    await expect(handleTicketUpdate("T-001", { ownerLine: "Finish T-001a first" }, "md", root)).rejects.toThrow(/item reference/);
    await roadmap(root, (r) => { r.phases[0]!.name = "Ship T-001a now"; });
    const md = (await view(root)).markdown;
    expect(md).toContain(`> Name: Ship ${P} now`);
    expect(md).not.toContain("T-001a");
    const { findRefs } = await import("../../src/core/owner-fields.js");
    expect(findRefs("see T-001a")).toEqual(["display id"]);
  });
});

describe("T-568 X3 and X4: the populations status counts", () => {
  async function messy(): Promise<string> {
    const root = await board();
    // An umbrella stored open whose only leaf is complete, plus a nested umbrella.
    await rawTicket(root, "T-010", { title: "U2", phase: "p1", status: "open" });
    await rawTicket(root, "T-011", { title: "U3", phase: "p1", parentTicket: "T-010", status: "open" });
    await rawTicket(root, "T-012", { title: "leaf", phase: "p1", parentTicket: "T-011", status: "complete" });
    // Archived and deleted children of T-001, and a duplicated id.
    await rawTicket(root, "T-020", { title: "arch", phase: "p1", parentTicket: "T-001", lifecycle: "archived", status: "open" });
    await rawTicket(root, "T-021", { title: "del", phase: "p1", parentTicket: "T-001", lifecycle: "deleted", status: "open" });
    await rawTicket(root, "T-070", { title: "dup", phase: "p1", status: "open" });
    await writeFile(join(root, ".story", "tickets", "T-070-copy.json"), JSON.stringify({ ...makeTicket({ id: "T-070", phase: "p1" }), title: "dup copy" }, null, 2));
    return root;
  }
  it("the owner page's totals equal status's totals", async () => {
    const { handleStatus } = await import("../../src/cli/commands/status.js");
    const root = await messy();
    const { state, warnings } = await loadProject(root);
    const status = JSON.parse((await handleStatus({ state, warnings, root, handoversDir: join(root, ".story", "handovers"), format: "json" } as never)).output).data;
    const q = (await view(root)).json.queries as Record<string, number>;
    expect(q["tickets.open"]).toBe(status.openTickets);
    expect(q["issues.open"]).toBe(status.openIssues);
  });
  it("each path's breakdown comes from the same counted active leaves as its status", async () => {
    const md = (await view(await messy())).markdown;
    // T-001's only counted active leaf is T-002 (in progress); archived and deleted children are left out.
    expect(md).toContain("  - inprogress: 0 done, 1 in progress, 0 not started");
    // T-010 and T-011 both reach the complete leaf T-012 through the nesting.
    expect(md.match(/  - complete: 1 done, 0 in progress, 0 not started/g)).toHaveLength(2);
    expect(md).not.toMatch(/complete: 0 done/);
  });
});

describe("T-568 X5: an unreadable ticket makes the phases partial", () => {
  it("beside loaded complete tickets, the Phases section is marked partial", async () => {
    const root = await board();
    await rawTicket(root, "T-002", { title: "Child", phase: "p1", parentTicket: "T-001", status: "complete" });
    const { state } = await loadProject(root);
    const md = renderOwnerView({ state, warnings: [{ file: ".story/tickets/T-099.json" }], now: new Date() }).markdown;
    expect(md).toMatch(/^## Phases \(partial \(1 file\(s\) unreadable\)\)$/m);
  });
});
