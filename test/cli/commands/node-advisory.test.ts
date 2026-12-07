/**
 * T-577 commit C: the status advisory for a repository next to a federation
 * root that does not list it. Boards here are plain temp directories with a
 * `.story/config.json` (the reader needs nothing else); nothing spawns the CLI
 * and nothing under the real home is touched. Every silent row is PAIRED with
 * the nearest fixture that does show the line (T4), so the silence is shown to
 * come from the condition and not from a broken fixture.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, readFileSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ADVISORY_PARENT_ENTRIES,
  ADVISORY_REGISTRY_ENTRIES,
  federationAdvisory,
  type AdvisoryHooks,
} from "../../../src/core/federation-advisory.js";
import { handleStatus } from "../../../src/cli/commands/status.js";
import { shellQuote } from "../../../src/core/node-register.js";
import { makeState } from "../../core/test-factories.js";
import type { CommandContext } from "../../../src/cli/run.js";
import type { Config } from "../../../src/models/config.js";
import { initProject } from "../../../src/core/init.js";
import { E2ECliFixture } from "../../helpers/e2e-cli.js";

const dirs: string[] = [];
const locked: string[] = [];
afterEach(() => {
  for (const p of locked.splice(0)) chmodSync(p, 0o755);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "t577c-")));
  dirs.push(d);
  return d;
}
function board(dir: string, config: Record<string, unknown>): string {
  mkdirSync(join(dir, ".story"), { recursive: true });
  writeFileSync(join(dir, ".story", "config.json"), JSON.stringify(config, null, 2) + "\n");
  return realpathSync(dir);
}
const APP = { version: 2, project: "app", type: "npm" };
const orch = (nodes: Record<string, { path: string }> = {}, extra: Record<string, unknown> = {}) => ({ version: 2, project: "root", type: "orchestrator", nodes, ...extra });

/** base/app (this board) and base/root (an orchestrator with the given nodes). */
function sibling(nodes: Record<string, { path: string }> = {}): { base: string; app: string; root: string } {
  const base = tmp();
  const root = board(join(base, "root"), orch(nodes));
  const app = board(join(base, "app"), APP);
  return { base, app, root };
}
const advise = (app: string, extra: Record<string, unknown> = {}, hooks?: AdvisoryHooks) => federationAdvisory(app, { ...APP, ...extra }, hooks);

describe("the sibling layout (primary)", () => {
  it("shows on the unregistered sibling, naming the root and the register command", () => {
    const { app, root } = sibling();
    const a = advise(app);
    expect(a).toMatchObject({ kind: "possible", roots: [root] });
    expect(a!.line).toContain(`storybloq node register ${shellQuote(app)}`);
    expect(a!.line).toContain(root);
  });

  it("absent on the registered sibling (relative, absolute and tilde-free entries)", () => {
    for (const path of ["../app", "__ABS__"]) {
      const base = tmp();
      const app = board(join(base, "app"), APP);
      board(join(base, "root"), orch({ app: { path: path === "__ABS__" ? app : path } }));
      expect(advise(app), path).toBeNull();
    }
  });

  it("a registry entry that reaches this board through a link settles as listed (silent); paired: a link to another directory shows", () => {
    const { base, app } = sibling();
    const other = tmp();
    symlinkSync(app, join(other, "to-app"));
    board(join(base, "root"), orch({ app: { path: join(other, "to-app") } }));
    expect(advise(app)).toBeNull();
    const elsewhere = tmp();
    mkdirSync(join(elsewhere, "x"));
    symlinkSync(join(elsewhere, "x"), join(other, "to-x"));
    board(join(base, "root"), orch({ x: { path: join(other, "to-x") } }));
    expect(advise(app)?.kind).toBe("possible");
  });

  it("dev/ino settles an entry whose realpath differs (a case or mount alias), paired with a different inode", () => {
    const { base, app } = sibling();
    const extra = join(tmp(), "alias");
    mkdirSync(extra);
    board(join(base, "root"), orch({ app: { path: extra } }));
    const st = statSync(app);
    expect(advise(app, {}, { lookup: () => ({ real: "/somewhere/else", dev: st.dev, ino: st.ino }) })).toBeNull();
    expect(advise(app, {}, { lookup: () => ({ real: "/somewhere/else", dev: st.dev, ino: st.ino + 1 }) })?.kind).toBe("possible");
  });

  it("the parent itself as the federation root (nested layout)", () => {
    const base = tmp();
    board(base, orch());
    const app = board(join(base, "app"), APP);
    expect(advise(app)).toMatchObject({ kind: "possible", roots: [base] });
    board(base, orch({ app: { path: "app" } }));
    expect(advise(app)).toBeNull();
  });

  it("a missing registry entry is not this board: beside an unlisting root the line shows (one stale entry does not silence)", () => {
    const { base, app } = sibling();
    board(join(base, "root"), orch({ gone: { path: join(base, "missing") } }));
    expect(advise(app)?.kind).toBe("possible");
  });

  it("A1: a board reached through a linked spelling of its own path still gets its line", () => {
    const { base, root } = sibling();
    const link = join(tmp(), "via-link");
    symlinkSync(base, link);
    expect(advise(join(link, "app"))).toMatchObject({ kind: "possible", roots: [root] });
  });

  it("repeated calls give the same line", () => {
    const { app } = sibling();
    expect(advise(app)).toEqual(advise(app));
  });
});

describe("the hint and several candidates", () => {
  it("a federationHint naming an unlisting root gives the imperative line; without the hint the same root (as a sibling) gives the possibility line", () => {
    const { app, root } = sibling();
    const hinted = advise(app, { federationHint: "../root" });
    expect(hinted).toMatchObject({ kind: "hint", roots: [root] });
    expect(hinted!.line).toMatch(/is not registered with its federation root/);
    expect(hinted!.line).toContain(`storybloq node register ${shellQuote(app)}`);
    expect(advise(app)?.kind).toBe("possible");
  });

  it("a hint outside the neighbourhood is a candidate too", () => {
    const base = tmp();
    const app = board(join(base, "app"), APP);
    const far = board(join(tmp(), "fed"), orch());
    expect(advise(app)).toBeNull();
    expect(advise(app, { federationHint: far })).toMatchObject({ kind: "hint", roots: [far] });
  });

  it("several unlisting roots: one line with the count and no command", () => {
    const { base, app } = sibling();
    board(join(base, "root2"), orch());
    const a = advise(app);
    expect(a?.kind).toBe("several");
    expect(a!.line).toMatch(/^Federation: 2 federation roots/);
    expect(a!.line).not.toMatch(/node register \//);
  });

  it("one root listing this board silences the advisory even beside an unlisting one", () => {
    const { base, app } = sibling({ app: { path: "../app" } });
    board(join(base, "root2"), orch());
    expect(advise(app)).toBeNull();
  });
});

describe("silent when inconclusive (each paired with the showing fixture)", () => {
  it("a symlinked candidate directory", () => {
    const base = tmp();
    const app = board(join(base, "app"), APP);
    const real = board(join(tmp(), "root"), orch());
    symlinkSync(real, join(base, "root"));
    expect(advise(app)).toBeNull();
    rmSync(join(base, "root"));
    board(join(base, "root"), orch());
    expect(advise(app)?.kind).toBe("possible");
  });

  it("a symlinked .story", () => {
    const base = tmp();
    const app = board(join(base, "app"), APP);
    const real = board(join(tmp(), "r"), orch());
    mkdirSync(join(base, "root"));
    symlinkSync(join(real, ".story"), join(base, "root", ".story"));
    expect(advise(app)).toBeNull();
    rmSync(join(base, "root", ".story"));
    board(join(base, "root"), orch());
    expect(advise(app)?.kind).toBe("possible");
  });

  it("a FIFO config (silent; that it is never opened is not observable here)", () => {
    const base = tmp();
    const app = board(join(base, "app"), APP);
    mkdirSync(join(base, "root", ".story"), { recursive: true });
    expect(spawnSync("mkfifo", [join(base, "root", ".story", "config.json")]).status).toBe(0);
    expect(advise(app)).toBeNull();
    rmSync(join(base, "root", ".story", "config.json"));
    board(join(base, "root"), orch());
    expect(advise(app)?.kind).toBe("possible");
  });

  it("an oversized config (over 256 KiB)", () => {
    const { base, app } = sibling();
    board(join(base, "root"), orch({}, { pad: "x".repeat(256 * 1024) }));
    expect(advise(app)).toBeNull();
    board(join(base, "root"), orch({}, { pad: "x".repeat(200 * 1024) }));
    expect(advise(app)?.kind).toBe("possible");
  });

  it("over 1 MiB read across candidates", () => {
    const { base, app } = sibling();
    for (const n of ["a", "b", "c", "d", "e"]) board(join(base, n), { type: "npm", pad: "x".repeat(250 * 1024) });
    expect(advise(app)).toBeNull();
    rmSync(join(base, "e"), { recursive: true });
    expect(advise(app)?.kind).toBe("possible");
  });

  it(`a registry over ${ADVISORY_REGISTRY_ENTRIES} entries`, () => {
    const { base, app } = sibling();
    const pool = tmp();
    const nodes = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => {
      mkdirSync(join(pool, `n${i}`), { recursive: true });
      return [`n${i}`, { path: join(pool, `n${i}`) }];
    }));
    board(join(base, "root"), orch(nodes(ADVISORY_REGISTRY_ENTRIES + 1)));
    expect(advise(app)).toBeNull();
    board(join(base, "root"), orch(nodes(ADVISORY_REGISTRY_ENTRIES)));
    expect(advise(app)?.kind).toBe("possible");
  });

  it("a registry entry that cannot be resolved for a reason other than absence (unreadable), paired with it readable", () => {
    const { base, app } = sibling();
    const locked_ = join(tmp(), "locked");
    mkdirSync(join(locked_, "inner"), { recursive: true });
    board(join(base, "root"), orch({ x: { path: join(locked_, "inner") } }));
    chmodSync(locked_, 0o000);
    locked.push(locked_);
    expect(advise(app)).toBeNull();
    chmodSync(locked_, 0o755);
    expect(advise(app)?.kind).toBe("possible");
  });

  it("A1: a hint with a link in the middle is silent; the canonical spelling of the same root shows", () => {
    const base = tmp();
    const app = board(join(base, "app"), APP);
    const far = tmp();
    const fed = board(join(far, "real", "fed"), orch());
    symlinkSync(join(far, "real"), join(far, "alias"));
    expect(advise(app, { federationHint: join(far, "alias", "fed") })).toBeNull();
    expect(advise(app, { federationHint: fed })).toMatchObject({ kind: "hint", roots: [fed] });
  });

  it(`a parent over ${ADVISORY_PARENT_ENTRIES} entries`, () => {
    const { base, app } = sibling();
    for (let i = 0; i < ADVISORY_PARENT_ENTRIES - 2; i++) writeFileSync(join(base, `f${i}`), "");
    expect(advise(app)?.kind).toBe("possible");
    writeFileSync(join(base, "one-more"), "");
    expect(advise(app)).toBeNull();
  });

  it("an unreadable parent", () => {
    const { base, app } = sibling();
    chmodSync(base, 0o311);
    locked.push(base);
    expect(advise(app)).toBeNull();
    chmodSync(base, 0o755);
    expect(advise(app)?.kind).toBe("possible");
  });

  it("a malformed candidate config", () => {
    const { base, app } = sibling();
    writeFileSync(join(base, "root", ".story", "config.json"), "{");
    expect(advise(app)).toBeNull();
    board(join(base, "root"), orch());
    expect(advise(app)?.kind).toBe("possible");
  });
});

describe("skipped", () => {
  it("with a pointer, as an orchestrator, with federationAdvisory false, or with a malformed hint; paired with the plain board", () => {
    const { app } = sibling();
    expect(advise(app, { orchestrator: "../root" })).toBeNull();
    expect(advise(app, { type: "orchestrator" })).toBeNull();
    expect(advise(app, { federationAdvisory: false })).toBeNull();
    expect(advise(app, { federationHint: 7 })).toBeNull();
    expect(advise(app, { federationAdvisory: "false" })?.kind).toBe("possible");
    expect(advise(app)?.kind).toBe("possible");
  });
});

describe("status carries it", () => {
  const ctxFor = (root: string, format: "md" | "json"): CommandContext => {
    const base = makeState();
    return { state: makeState({ config: { ...base.config, ...APP } as unknown as Config }), warnings: [], root, handoversDir: join(root, ".story", "handovers"), format };
  };

  it("Markdown gets the line, full and compact JSON get data.federationAdvisory", async () => {
    const { app } = sibling();
    const md = await handleStatus(ctxFor(app, "md"));
    expect(md.output).toMatch(/\n\nFederation: .* is a federation root that does not list this repository/);
    const full = JSON.parse((await handleStatus(ctxFor(app, "json"))).output);
    expect(full.data.federationAdvisory).toMatchObject({ kind: "possible" });
    const compact = JSON.parse((await handleStatus(ctxFor(app, "md"), null, { compact: true })).output);
    expect(compact.data.federationAdvisory).toMatchObject({ kind: "possible" });
  });

  it("a board with nothing to say has no key in compact JSON (T-320 key list unchanged)", async () => {
    const { app } = sibling({ app: { path: "../app" } });
    const compact = JSON.parse((await handleStatus(ctxFor(app, "json"), null, { compact: true })).output);
    expect("federationAdvisory" in compact.data).toBe(false);
    const md = await handleStatus(ctxFor(app, "md"));
    expect(md.output).not.toMatch(/Federation: /);
  });
});

describe("published 1.16.0 keeps the two top-level keys", () => {
  const OLD = process.env.SB1160_CLI ?? "";
  const old = OLD !== "" ? it : it.skip;
  let fixture: E2ECliFixture | undefined;
  beforeAll(async () => {
    if (OLD === "") return;
    fixture = await E2ECliFixture.create();
    if (!existsSync(OLD)) throw new Error(`SB1160_CLI names ${OLD}, which does not exist`);
    const v = spawnSync(process.execPath, [OLD, "--version"], { encoding: "utf-8", env: fixture.env(), timeout: 60_000 });
    if (v.stdout.trim().split("\n").at(-1) !== "1.16.0") throw new Error(`SB1160_CLI reports ${JSON.stringify(v.stdout.trim())}, not 1.16.0`);
  });

  old("a 1.16.0 config write and status keep federationHint, federationAdvisory and an unrelated unknown key", async () => {
    const base = tmp();
    const app = join(base, "app");
    mkdirSync(app);
    await initProject(app, { name: "app", type: "npm" });
    const cfgPath = join(app, ".story", "config.json");
    const before = JSON.parse(readFileSync(cfgPath, "utf-8"));
    writeFileSync(cfgPath, JSON.stringify({ ...before, federationHint: "../root", federationAdvisory: false, someUnknownKey: { a: 1 } }, null, 2) + "\n");
    const run = (...args: string[]) => spawnSync(process.execPath, [OLD, ...args], { cwd: app, encoding: "utf-8", env: { ...fixture!.env(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, timeout: 120_000 });
    const w = run("config", "set-overrides", "--json", JSON.stringify({ maxTicketsPerSession: 3 }));
    expect(w.status, w.stderr + w.stdout).toBe(0);
    const st = run("status");
    expect(st.status, st.stderr + st.stdout).toBe(0);
    expect(JSON.parse(readFileSync(cfgPath, "utf-8"))).toMatchObject({ federationHint: "../root", federationAdvisory: false, someUnknownKey: { a: 1 }, recipeOverrides: expect.objectContaining({ maxTicketsPerSession: 3 }) });
  });
});
