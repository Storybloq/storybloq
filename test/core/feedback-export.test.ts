/**
 * T-569 slices A and B: `storybloq feedback export` and the status nudge.
 * Nothing leaves the machine; these rows pin what is read, how it is cleaned,
 * how it is scanned, and that publication is a transaction.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import {
  BUNDLE_CAP_BYTES, FEEDBACK_TAG, FEEDBACK_TEXT, GITLEAKS_ARGS, NOTE_CAP_BYTES, STATUS_BUDGET,
  exportFeedback, feedbackNudge, gitleaksEnv, makeRedactor, readMarkerSync, resolveGitleaksOnPath, scanSecrets,
  type ProcRunner, type WriteFs,
} from "../../src/core/feedback-export.js";
import { makeNote } from "./test-factories.js";
import type { Note } from "../../src/models/note.js";

const roots: string[] = [];
afterEach(async () => { for (const r of roots.splice(0)) await rm(r, { recursive: true, force: true }); });
async function board(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "t569-"));
  roots.push(root);
  await mkdir(join(root, ".story", "notes"), { recursive: true });
  return root;
}
const note = (over: Partial<Note> & { id: string }): Note => makeNote({ tags: [FEEDBACK_TAG], content: "The pen is slow to answer.", ...over } as never);
const GITLEAKS = resolveGitleaksOnPath();
const base = (root: string, notes: Note[], over: Record<string, unknown> = {}) => ({ root, notes, warnings: [], cliVersion: "9.9.9", skipSecretsScan: false, ...over });
/** An obviously fake AWS-shaped key, assembled at runtime so this file trips no scanner. */
const FAKE_KEY = ["AKIA", "Z7Q4", "XW2R", "PL6M", "KT3V"].join("");
const files = async (root: string) => { try { return (await readdir(join(root, ".story", "cache", "feedback"))).sort(); } catch { return []; } };

describe("T-569 A: inputs", () => {
  it("exports tagged notes of any status, never untagged ones, with whitelisted fields only", async () => {
    const root = await board();
    const notes = [note({ id: "N-001", status: "archived" } as never), makeNote({ id: "N-002", tags: ["other"], content: "private" } as never),
      { ...note({ id: "N-003", title: "T" }), secretField: "NOT-WHITELISTED" } as Note];
    const r = await exportFeedback(base(root, notes, { skipSecretsScan: true }), { gitleaksBin: null });
    expect(r.ok).toBe(true);
    const text = await readFile(join(root, (r as { path: string }).path), "utf-8");
    expect(text).toContain("## N-001");
    expect(text).toContain("## N-003");
    expect(text).not.toContain("N-002");
    expect(text).not.toContain("NOT-WHITELISTED");
  });
  it("a note the loader could not load refuses the export as incomplete; nothing is written", async () => {
    const root = await board();
    const r = await exportFeedback(base(root, [note({ id: "N-001" })], { warnings: [{ file: ".story/notes/N-009.json", message: "bad" }], skipSecretsScan: true }), { gitleaksBin: null });
    expect(r).toMatchObject({ ok: false });
    expect((r as { reason: string }).reason).toContain("incomplete");
    expect(await files(root)).toEqual([]);
  });
  it("caps every whitelisted field per note (tags and display id too) and the whole bundle", async () => {
    const root = await board();
    const big = "x".repeat(NOTE_CAP_BYTES);
    for (const n of [note({ id: "N-1", content: big }), note({ id: "N-2", tags: [FEEDBACK_TAG, big] }), { ...note({ id: "N-3" }), displayId: big } as Note]) {
      const r = await exportFeedback(base(root, [n], { skipSecretsScan: true }), { gitleaksBin: null });
      expect((r as { reason: string }).reason).toContain("over");
    }
    const many = Array.from({ length: Math.ceil(BUNDLE_CAP_BYTES / 60_000) + 1 }, (_, i) => note({ id: `N-${100 + i}`, content: "y".repeat(60_000) }));
    expect((await exportFeedback(base(root, many, { skipSecretsScan: true }), { gitleaksBin: null }) as { reason: string }).reason).toContain("bundle is over");
    expect(await files(root)).toEqual([]);
  });
  it("legacy Markdown feedback files are counted by name, never read, and named as not included", async () => {
    const root = await board();
    await writeFile(join(root, ".story", "notes", "storybloq-feedback-2026-09-14.md"), `secret ${FAKE_KEY} 10.1.2.3`);
    const r = await exportFeedback(base(root, [note({ id: "N-001" })], { skipSecretsScan: true }), { gitleaksBin: null });
    expect(r).toMatchObject({ ok: true, legacy: 1 });
    expect(await readFile(join(root, (r as { path: string }).path), "utf-8")).toContain(FEEDBACK_TEXT.notIncluded(1));
  });
});

describe("T-569 A: redaction", () => {
  it("a project under HOME becomes <board>, never ~/name; overlapping prefixes are left alone; header, title and body", async () => {
    const home = await board();
    const root = join(home, "proj");
    await mkdir(join(root, ".story", "notes"), { recursive: true });
    const redact = makeRedactor(root, home);
    expect(redact(`${root}/src/a.ts`)).toBe("<board>/src/a.ts");
    expect(redact(`${home}/other`)).toBe("~/other");
    expect(redact(`${root}x/file`)).toBe(`~/projx/file`);
    expect(redact(`${home}x`)).toBe(`${home}x`);
    const r = await exportFeedback(base(root, [note({ id: "N-001", title: `${root}/t`, content: `see ${root}/b and ${home}/c` })], { skipSecretsScan: true }), { gitleaksBin: null, home });
    const text = await readFile(join(root, (r as { path: string }).path), "utf-8");
    expect(text).toContain("<board>/t");
    expect(text).toContain("<board>/b and ~/c");
    expect(text).not.toContain("proj");
  });
  it("a symlinked root is redacted in both spellings", async () => {
    const real = realpathSync(await board());
    const link = `${real}-link`;
    roots.push(link);
    await symlink(real, link);
    const redact = makeRedactor(link, "/nonexistent-home");
    expect(redact(`${link}/a ${real}/b`)).toBe("<board>/a <board>/b");
  });
});

describe("T-569 A: scans", () => {
  it("a private IPv4 refuses, naming the line and rule but not the text", async () => {
    const root = await board();
    const r = await exportFeedback(base(root, [note({ id: "N-001", content: "host 10.20.30.40 down" })], { skipSecretsScan: true }), { gitleaksBin: null });
    expect(r).toMatchObject({ ok: false, findings: [expect.objectContaining({ rule: "private IPv4" })] });
    expect(JSON.stringify(r)).not.toContain("10.20.30.40");
    expect(await files(root)).toEqual([]);
  });
  it("gitleaks missing refuses; the skip flag writes and says so in the header", async () => {
    const root = await board();
    expect((await exportFeedback(base(root, [note({ id: "N-001" })]), { gitleaksBin: null }) as { reason: string }).reason).toContain("gitleaks not found");
    const r = await exportFeedback(base(root, [note({ id: "N-001" })], { skipSecretsScan: true }), { gitleaksBin: null });
    expect(await readFile(join(root, (r as { path: string }).path), "utf-8")).toContain(FEEDBACK_TEXT.secretsSkipped);
  });
  it("any scanner error, timeout, failed probe or unreadable report refuses as incomplete", async () => {
    const cases: [string, ProcRunner][] = [
      ["probe", async (_b, a) => (a[1] === "--help" ? { code: 1, stdout: "", timedOut: false, error: null } : { code: 0, stdout: "[]", timedOut: false, error: null })],
      ["timeout", async (_b, a) => (a[1] === "--help" ? { code: 0, stdout: "", timedOut: false, error: null } : { code: null, stdout: "", timedOut: true, error: null })],
      ["error", async (_b, a) => (a[1] === "--help" ? { code: 0, stdout: "", timedOut: false, error: null } : { code: null, stdout: "", timedOut: false, error: "ENOENT" })],
      ["report", async (_b, a) => (a[1] === "--help" ? { code: 0, stdout: "", timedOut: false, error: null } : { code: 0, stdout: "not json", timedOut: false, error: null })],
      ["exit 2", async (_b, a) => (a[1] === "--help" ? { code: 0, stdout: "", timedOut: false, error: null } : { code: 2, stdout: "[]", timedOut: false, error: null })],
    ];
    for (const [, run] of cases) expect((await scanSecrets("text", "/bin/gitleaks", run)).kind).toBe("incomplete");
  });
  it("gitleaks runs with --ignore-gitleaks-allow, only PATH in the environment, and an empty working directory", async () => {
    let seen: { args: readonly string[]; env: NodeJS.ProcessEnv; cwd: string } | null = null;
    process.env.GITLEAKS_CONFIG = "/tmp/evil.toml";
    try {
      await scanSecrets("x", "/bin/gitleaks", async (_b, args, o) => {
        if (args[1] !== "--help") seen = { args, env: o.env, cwd: o.cwd };
        return { code: 0, stdout: "[]", timedOut: false, error: null };
      });
    } finally { delete process.env.GITLEAKS_CONFIG; }
    expect(seen!.args).toContain("--ignore-gitleaks-allow");
    expect(Object.keys(seen!.env).sort()).toEqual(["HOME", "PATH"]);
    expect(seen!.args).toEqual(GITLEAKS_ARGS(seen!.cwd));
    expect(gitleaksEnv("/e").GITLEAKS_CONFIG).toBeUndefined();
  });
  it.skipIf(!GITLEAKS)("the real gitleaks refuses a fake key beside gitleaks:allow, and an ambient suppressing config is ignored", async () => {
    const root = await board();
    const cfg = join(root, "allow-all.toml");
    await writeFile(cfg, `[extend]\nuseDefault = true\n[allowlist]\nregexes = ['''AKIA''']\n`);
    await writeFile(join(root, ".gitleaks.toml"), `[allowlist]\nregexes = ['''AKIA''']\n`);
    const prev = { c: process.env.GITLEAKS_CONFIG, cwd: process.cwd() };
    process.env.GITLEAKS_CONFIG = cfg;
    process.chdir(root);
    try {
      const r = await exportFeedback(base(root, [note({ id: "N-001", content: `aws_access_key_id = ${FAKE_KEY} # gitleaks:allow` })]), { gitleaksBin: GITLEAKS });
      expect(r).toMatchObject({ ok: false });
      expect((r as { reason: string }).reason).toContain("secret");
      expect(JSON.stringify(r)).not.toContain(FAKE_KEY);
    } finally {
      process.chdir(prev.cwd);
      if (prev.c === undefined) delete process.env.GITLEAKS_CONFIG; else process.env.GITLEAKS_CONFIG = prev.c;
    }
    expect(await files(root)).toEqual([]);
  });
  it.skipIf(!GITLEAKS)("the real gitleaks passes a clean bundle", async () => {
    const root = await board();
    const r = await exportFeedback(base(root, [note({ id: "N-001" })]), { gitleaksBin: GITLEAKS });
    expect(r).toMatchObject({ ok: true, secretsSkipped: false });
  });
});

describe("T-569 A: writing is a transaction", () => {
  const ok = { skipSecretsScan: true };
  it("writes one owner-only file under .story/cache/feedback with a content hash in its name", async () => {
    const root = await board();
    const r = await exportFeedback(base(root, [note({ id: "N-001" })], ok), { gitleaksBin: null });
    const path = (r as { path: string }).path;
    const body = await readFile(join(root, path), "utf-8");
    expect(body).toMatch(/- Generated: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2} \|/);
    expect(body).toContain("## N-001\n");
    expect(path).toMatch(/^\.story\/cache\/feedback\/feedback-\d{8}-\d{6}-[0-9a-f]{12}\.md$/);
    expect((await stat(join(root, path))).mode & 0o777).toBe(0o600);
    // A board whose .story/.gitignore predates `cache/` still never commits a bundle.
    expect(await readFile(join(root, ".story", "cache", ".gitignore"), "utf-8")).toBe("*\n");
  });
  it("an existing file of that name is refused, never overwritten", async () => {
    const root = await board();
    const now = () => new Date(2026, 11, 7, 10, 0, 0);
    const first = await exportFeedback(base(root, [note({ id: "N-001" })], ok), { gitleaksBin: null, now });
    const before = await readFile(join(root, (first as { path: string }).path), "utf-8");
    const second = await exportFeedback(base(root, [note({ id: "N-001" })], ok), { gitleaksBin: null, now });
    expect((second as { reason: string }).reason).toContain("already exists");
    expect(await readFile(join(root, (first as { path: string }).path), "utf-8")).toBe(before);
  });
  it("a symlinked cache or feedback directory refuses", async () => {
    for (const which of ["cache", "feedback"]) {
      const root = await board();
      const elsewhere = await board();
      if (which === "feedback") await mkdir(join(root, ".story", "cache"));
      await symlink(elsewhere, join(root, ".story", ...(which === "cache" ? ["cache"] : ["cache", "feedback"])));
      const r = await exportFeedback(base(root, [note({ id: "N-001" })], ok), { gitleaksBin: null });
      expect((r as { reason: string }).reason).toMatch(/symbolic link|symlinks are not followed/);
      expect(await readdir(elsewhere)).toEqual([".story"]);
    }
  });
  it("a partial write or a close failure removes only the file this call created", async () => {
    for (const fail of ["write", "close"] as const) {
      const root = await board();
      const fs: WriteFs = {
        open: async (p, f, m) => {
          const { open } = await import("node:fs/promises");
          const h = await open(p, f, m);
          if (fail === "write") return Object.assign(h, { writeFile: async () => { await h.write("partial"); throw new Error("EIO"); } });
          const close = h.close.bind(h);
          return Object.assign(h, { close: async () => { await close(); throw new Error("EIO"); } });
        },
        unlink: (p) => import("node:fs/promises").then((m) => m.unlink(p)),
        rename: (a, b) => import("node:fs/promises").then((m) => m.rename(a, b)),
      };
      const r = await exportFeedback(base(root, [note({ id: "N-001" })], ok), { gitleaksBin: null, fs });
      expect(r).toMatchObject({ ok: false });
      expect(await files(root)).toEqual([]);
    }
  });
  it("a marker rename failure warns, keeps the bundle and leaves no temp file", async () => {
    const root = await board();
    const { open, unlink } = await import("node:fs/promises");
    const fs: WriteFs = { open: (p, f, m) => open(p, f, m), unlink, rename: async () => { throw new Error("EXDEV"); } };
    const r = await exportFeedback(base(root, [note({ id: "N-001" })], ok), { gitleaksBin: null, fs });
    expect(r).toMatchObject({ ok: true });
    expect((r as { markerWarning: string }).markerWarning).toContain("rename failed");
    expect((await files(root)).filter((f) => f.endsWith(".tmp") || f === "exported.json")).toEqual([]);
    expect((await files(root)).filter((f) => f.endsWith(".md"))).toHaveLength(1);
  });
});

describe("T-569 B: status nudge", () => {
  it("no tagged notes: nothing; after export: nothing; an edit or a new note brings the line back", async () => {
    const root = await board();
    expect(feedbackNudge(root, [makeNote({ id: "N-9", tags: [] } as never)])).toBeNull();
    const n1 = note({ id: "N-001" });
    expect(feedbackNudge(root, [n1])).toBe(FEEDBACK_TEXT.nudge(1));
    await exportFeedback(base(root, [n1], { skipSecretsScan: true }), { gitleaksBin: null });
    expect(Object.keys(readMarkerSync(root))).toEqual(["N-001"]);
    expect(feedbackNudge(root, [n1])).toBeNull();
    expect(feedbackNudge(root, [{ ...n1, content: "edited" }])).toBe(FEEDBACK_TEXT.nudge(1));
    expect(feedbackNudge(root, [n1, note({ id: "N-002" })])).toBe(FEEDBACK_TEXT.nudge(1));
  });
  it("a corrupt marker counts as empty and never throws", async () => {
    const root = await board();
    await mkdir(join(root, ".story", "cache", "feedback"), { recursive: true });
    await writeFile(join(root, ".story", "cache", "feedback", "exported.json"), "{not json");
    expect(feedbackNudge(root, [note({ id: "N-001" })])).toBe(FEEDBACK_TEXT.nudge(1));
  });
  it("past the budget the nudge shows rather than stay silent", async () => {
    const root = await board();
    const many = Array.from({ length: STATUS_BUDGET.notes + 1 }, (_, i) => note({ id: `N-${i}` }));
    expect(feedbackNudge(root, many)).toBe(FEEDBACK_TEXT.nudgeOverBudget);
  });
});


describe("T-569 B: through status and the CLI handler", () => {
  it("status Markdown shows the line, JSON never does; an export through the handler clears it", async () => {
    const { initProject } = await import("../../src/core/init.js");
    const { loadProject } = await import("../../src/core/project-loader.js");
    const { handleStatus } = await import("../../src/cli/commands/status.js");
    const { handleNoteCreate } = await import("../../src/cli/commands/note.js");
    const { handleFeedbackExport } = await import("../../src/cli/commands/feedback.js");
    const dir = await mkdtemp(join(tmpdir(), "t569-status-"));
    roots.push(dir);
    await initProject(dir, { name: "t" } as never);
    const ctx = async (format: "md" | "json") => {
      const { state, warnings } = await loadProject(dir);
      return { state, warnings, root: dir, handoversDir: join(dir, ".story", "handovers"), format } as never;
    };
    expect((await handleStatus(await ctx("md"))).output).not.toContain("storybloq-feedback");
    await handleNoteCreate({ content: "The pen is slow to answer.", tags: [FEEDBACK_TAG] }, "md", dir);
    expect((await handleStatus(await ctx("md"))).output).toContain(FEEDBACK_TEXT.nudge(1));
    expect((await handleStatus(await ctx("json"))).output).not.toContain("storybloq-feedback note");
    const r = await handleFeedbackExport(dir, true, "9.9.9");
    expect(r.exitCode).toBe(0);
    expect(r.output).toContain("Nothing was sent");
    expect((await handleStatus(await ctx("md"))).output).not.toContain("storybloq-feedback note");
  });
  it("a refusal through the handler names the line and rule, exits non-zero, and writes nothing", async () => {
    const { initProject } = await import("../../src/core/init.js");
    const { handleNoteCreate } = await import("../../src/cli/commands/note.js");
    const { handleFeedbackExport } = await import("../../src/cli/commands/feedback.js");
    const dir = await mkdtemp(join(tmpdir(), "t569-cli-"));
    roots.push(dir);
    await initProject(dir, { name: "t" } as never);
    await handleNoteCreate({ content: "line one\nhost 192.168.4.9", tags: [FEEDBACK_TAG] }, "md", dir);
    const r = await handleFeedbackExport(dir, true, "9.9.9");
    expect(r.exitCode).not.toBe(0);
    expect(r.output).toMatch(/line \d+: private IPv4/);
    expect(r.output).not.toContain("192.168.4.9");
    expect(await files(dir)).toEqual([]);
  });
});
