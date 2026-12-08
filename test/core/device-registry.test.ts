/**
 * T-573 slice 1: machine-wide device custody.
 *
 * V5 (binding): every row runs against a fresh temporary STORYBLOQ_GLOBAL_DIR,
 * stubbed BEFORE any production code resolves a path, and passes the store
 * root explicitly; nothing here may touch the real ~/.claude/storybloq.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import yargs from "yargs";
import { initProject } from "../../src/core/init.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { registerDeviceCommand } from "../../src/cli/register.js";
import { handleDevice } from "../../src/cli/commands/device.js";
import { handleRosterWrite } from "../../src/cli/commands/roster.js";
import { toolSchema } from "../mcp/tool-schema-helpers.js";
import { acquireProjectLockAsync, releaseProjectLock } from "../../src/core/project-lock.js";
import {
  __deviceRegistryTestHooks,
  DEVICE_LIST_BUDGET,
  DEVICE_SCAN_BUDGET,
  clearDevice,
  deviceStoreRoot,
  getDevice,
  holdDevice,
  listDevices,
  readCapped,
  returnDevice,
} from "../../src/core/device-registry.js";

const A = { client: "claude" as const, id: "session-aaaaaaaaaaaa" };
const B = { client: "codex" as const, id: "session-bbbbbbbbbbbb" };
const dirs: string[] = [];
let globalDir = "";
let store = "";
const originalCwd = process.cwd();

beforeEach(async () => {
  globalDir = await mkdtemp(join(tmpdir(), "device-global-"));
  dirs.push(globalDir);
  vi.stubEnv("STORYBLOQ_GLOBAL_DIR", globalDir);
  vi.stubEnv("STORYBLOQ_CLIENT", "claude");
  store = join(globalDir, "devices");
});
afterEach(async () => {
  process.chdir(originalCwd);
  process.exitCode = 0;
  __deviceRegistryTestHooks.deadlineMs = null;
  __deviceRegistryTestHooks.beforePublish = null;
  __deviceRegistryTestHooks.afterOpen = null;
  __deviceRegistryTestHooks.io = {};
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

const first = { id: "flip5", kind: "phone" as const, label: "Flip 5 test phone" };
const recordPath = (id = "flip5") => join(store, `${id}.json`);
const bytes = (id = "flip5") => fs.readFileSync(recordPath(id), "utf8");

async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "device-project-"));
  dirs.push(root);
  await initProject(root, { name: "device" });
  return root;
}

describe("V5: test isolation", () => {
  it("the production store path resolves under this test's temporary directory", () => {
    expect(deviceStoreRoot()).toBe(store);
    expect(deviceStoreRoot().startsWith(globalDir)).toBe(true);
  });
});

describe("custody", () => {
  it("D1: hold then who shows the holder, truncated", async () => {
    await holdDevice(A, first, store);
    const out = await handleDevice("who", { id: "flip5" }, { storeRoot: store, projectRoot: null });
    expect(out).toContain('flip5 (phone, "Flip 5 test phone"): held by claude:session-...');
    expect(out).not.toContain(A.id);
  });

  it("D2: a second holder is refused with a truncated id and nothing is written", async () => {
    await holdDevice(A, first, store);
    const before = bytes();
    await expect(holdDevice(B, { id: "flip5" }, store)).rejects.toThrow(/held by claude:session-\.\.\. since .*must be returned first/);
    expect(bytes()).toBe(before);
  });

  it("D3: two checkouts share one namespace: a hold made from project A refuses a hold from project B", async () => {
    const [a, b] = [await project(), await project()];
    await handleDevice("hold", { ...first, clientTaskId: A.id }, { projectRoot: a });
    vi.stubEnv("STORYBLOQ_CLIENT", "codex");
    await expect(handleDevice("hold", { id: "flip5", clientTaskId: B.id }, { projectRoot: b })).rejects.toThrow(/held by claude:session-/);
    expect(fs.existsSync(join(a, ".story", "devices"))).toBe(false);
    expect(fs.existsSync(recordPath())).toBe(true);
  });

  it("D4: hold and return without a resolved identity are refused before the lock is taken", async () => {
    await expect(holdDevice(null, first, store)).rejects.toThrow(/^Hold needs a resolved client task id/);
    await expect(returnDevice(null, "flip5", "no runner for 10 s", store)).rejects.toThrow(/^Return needs a resolved client task id/);
    expect(fs.existsSync(store)).toBe(false);
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "");
    vi.stubEnv("CODEX_THREAD_ID", "");
    await expect(handleDevice("hold", { ...first, clientTaskId: "bad id with spaces" }, { storeRoot: store, projectRoot: null })).rejects.toThrow(/^Hold needs a resolved client task id/);
    expect(fs.existsSync(join(store, ".lock"))).toBe(false);
  });

  it("D5/D6: return needs check and the holder", async () => {
    await holdDevice(A, first, store);
    await expect(returnDevice(A, "flip5", undefined, store)).rejects.toThrow(/Return needs check/);
    await expect(returnDevice(B, "flip5", "no runner", store)).rejects.toThrow(/held by claude:session-\.\.\., not by the caller/);
    const r = await returnDevice(A, "flip5", "no xcodebuild for 10 s", store);
    expect(r.holder).toBeNull();
    expect(r.lastReturn).toMatchObject({ by: A, check: "no xcodebuild for 10 s" });
    await expect(returnDevice(A, "flip5", "again", store)).rejects.toThrow(/is not held; nothing to return/);
    await expect(holdDevice(B, { id: "flip5" }, store)).resolves.toMatchObject({ changed: true });
  });

  it("D7: clear records the previous holder, reason and check; clear on unheld is refused; MCP has no clear", async () => {
    await holdDevice(A, first, store);
    const r = await clearDevice("flip5", "session crashed overnight", "no runner process for 10 s", store);
    expect(r.holder).toBeNull();
    expect(r.lastClear).toMatchObject({ previousHolder: A, reason: "session crashed overnight", check: "no runner process for 10 s" });
    await expect(clearDevice("flip5", "again", "again", store)).rejects.toThrow(/is not held; nothing to clear/);
    await expect(handleDevice("clear", { id: "flip5", reason: "r" }, { storeRoot: store, projectRoot: null })).rejects.toThrow(/clear needs check/);
  });

  it("D9: a retried hold by the same holder is idempotent and writes nothing", async () => {
    await holdDevice(A, first, store);
    const before = fs.statSync(recordPath()).mtimeMs;
    const st = fs.statSync(recordPath()).ino;
    const again = await holdDevice(A, { id: "flip5" }, store);
    expect(again.changed).toBe(false);
    expect(fs.statSync(recordPath()).ino).toBe(st);
    expect(fs.statSync(recordPath()).mtimeMs).toBe(before);
  });

  it("D14: a different kind or label on an existing id is refused; a first hold needs both", async () => {
    await expect(holdDevice(A, { id: "flip5", kind: "phone" }, store)).rejects.toThrow(/first hold needs kind and label/);
    await holdDevice(A, first, store);
    await expect(holdDevice(A, { id: "flip5", kind: "tablet" }, store)).rejects.toThrow(/a different kind or label is refused/);
    await expect(holdDevice(A, { id: "flip5", label: "Other" }, store)).rejects.toThrow(/a different kind or label is refused/);
  });

  it("D15: who distinguishes an unknown id from a registered, unheld one", async () => {
    const who = (id: string) => handleDevice("who", { id }, { storeRoot: store, projectRoot: null });
    expect(await who("flip5")).toBe("no device flip5 is registered");
    await holdDevice(A, first, store);
    await returnDevice(A, "flip5", "ok", store);
    expect(await who("flip5")).toContain("registered, not held");
  });

  it("D16: the directory is 0700 and records 0600", async () => {
    await holdDevice(A, first, store);
    expect(fs.statSync(store).mode & 0o777).toBe(0o700);
    expect(fs.statSync(recordPath()).mode & 0o777).toBe(0o600);
  });
});

describe("D9: concurrency and interruption", () => {
  it("two concurrent holds leave exactly one holder and one refusal", async () => {
    const results = await Promise.allSettled([holdDevice(A, first, store), holdDevice(B, first, store)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
  });

  it("hold against return is serialised: the outcome is one consistent record", async () => {
    await holdDevice(A, first, store);
    const results = await Promise.allSettled([returnDevice(A, "flip5", "ok", store), holdDevice(B, { id: "flip5" }, store)]);
    const entry = getDevice("flip5", store)!;
    expect(entry.state).toBe("ok");
    const holder = entry.state === "ok" ? entry.record.holder : null;
    if (results[1]!.status === "fulfilled") expect(holder).toEqual(B);
    else expect(holder).toBeNull();
  });

  it("an interrupted publish leaves the old record intact, and a stray temp file is never listed", async () => {
    await holdDevice(A, first, store);
    const before = bytes();
    __deviceRegistryTestHooks.beforePublish = () => { throw new Error("killed mid-write"); };
    await expect(returnDevice(A, "flip5", "ok", store)).rejects.toThrow(/killed mid-write/);
    expect(bytes()).toBe(before);
    expect(fs.readdirSync(store).filter((n) => n.includes(".tmp."))).toEqual([]);
    fs.writeFileSync(join(store, "flip5.json.tmp.123.00000000-0000-4000-8000-000000000000"), "{");
    expect(listDevices(store).entries.map((e) => e.id)).toEqual(["flip5"]);
    __deviceRegistryTestHooks.beforePublish = null;
    expect(fs.existsSync(join(store, ".lock"))).toBe(false);
  });
});

describe("AA1/AA2: publication writes every byte and leaves no temp of its own", () => {
  const temps = () => fs.readdirSync(store).filter((n) => n.includes(".tmp."));
  async function returned() {
    await holdDevice(A, first, store);
    await returnDevice(A, "flip5", "ok", store);
    return bytes();
  }

  it("AA1: short writes are continued until the record is complete", async () => {
    await returned();
    const real = fs.writeSync;
    let calls = 0;
    __deviceRegistryTestHooks.io = {
      write: ((fd: number, buf: Buffer, off: number, len: number, pos: number) => { calls++; return real(fd, buf, off, Math.min(len, 7), pos); }) as never,
    };
    await holdDevice(B, { id: "flip5" }, store);
    expect(calls).toBeGreaterThan(5);
    expect(JSON.parse(bytes())).toMatchObject({ id: "flip5", holder: B });
    expect(temps()).toEqual([]);
  });

  it("AA1: a write that makes no progress refuses and the old record stands", async () => {
    const before = await returned();
    __deviceRegistryTestHooks.io = { write: (() => 0) as never };
    await expect(holdDevice(B, { id: "flip5" }, store)).rejects.toThrow(/made no progress/);
    expect(bytes()).toBe(before);
    expect(temps()).toEqual([]);
  });

  it.each([
    ["write", { write: (() => { throw Object.assign(new Error("EIO write"), { code: "EIO" }); }) as never }],
    ["fsync", { fsync: (() => { throw Object.assign(new Error("EIO fsync"), { code: "EIO" }); }) as never }],
    ["rename", { rename: (() => { throw Object.assign(new Error("EXDEV rename"), { code: "EXDEV" }); }) as never }],
  ])("AA2: a %s failure leaves the prior record intact and no temp of this call", async (_n, io) => {
    const before = await returned();
    __deviceRegistryTestHooks.io = io;
    await expect(holdDevice(B, { id: "flip5" }, store)).rejects.toThrow(/EIO|EXDEV/);
    expect(bytes()).toBe(before);
    expect(temps()).toEqual([]);
  });
});

describe("V1: lock failures keep their distinctions", () => {
  const lockPath = () => join(store, ".lock");
  const body = (pid: number) => JSON.stringify({ pid, token: "t0ken", acquiredAt: Date.now(), processSignature: null });
  async function prepared() {
    await holdDevice(A, first, store);
    await returnDevice(A, "flip5", "ok", store);
    __deviceRegistryTestHooks.deadlineMs = 300;
  }

  it("a dead owner's lock is recovered and the hold succeeds", async () => {
    await prepared();
    const dead = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).toString());
    fs.writeFileSync(lockPath(), body(dead));
    await expect(holdDevice(B, { id: "flip5" }, store)).resolves.toMatchObject({ changed: true });
  });

  it("a live owner refuses as busy, with no manual step", async () => {
    await prepared();
    const live = await acquireProjectLockAsync(lockPath());
    try {
      const err = await holdDevice(B, { id: "flip5" }, store).catch((e: Error) => e);
      expect(String(err)).toMatch(/device registry busy: another live storybloq process holds/);
      expect(String(err)).not.toMatch(/by hand/);
    } finally {
      releaseProjectLock(live);
    }
  });

  it("an owner whose identity cannot be read names the lock file and the manual step", async () => {
    await prepared();
    fs.writeFileSync(lockPath(), "not json");
    await expect(holdDevice(B, { id: "flip5" }, store)).rejects.toThrow(/identity cannot be confirmed\. Confirm no storybloq device command is running, then remove .*\.lock by hand/);
  });

  it("an abandoned steal lock names itself and the manual step", async () => {
    await prepared();
    const dead = Number(execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]).toString());
    fs.writeFileSync(lockPath(), body(dead));
    fs.mkdirSync(`${lockPath()}-steal`);
    await expect(holdDevice(B, { id: "flip5" }, store)).rejects.toThrow(/abandoned steal lock .* remove .*\.lock-steal by hand/);
  });

  it("ownership lost before publication writes nothing", async () => {
    await prepared();
    const before = bytes();
    __deviceRegistryTestHooks.beforePublish = () => {
      fs.unlinkSync(lockPath());
      fs.writeFileSync(lockPath(), body(process.pid));
    };
    await expect(holdDevice(B, { id: "flip5" }, store)).rejects.toThrow(/lock was lost before publishing; nothing was written/);
    expect(bytes()).toBe(before);
    expect(fs.readdirSync(store).filter((n) => n.includes(".tmp."))).toEqual([]);
  });

  it("W1: the record is staged and fsynced before the lock check, and a lock replaced after staging leaves the record unchanged", async () => {
    await prepared();
    const before = bytes();
    let staged: string[] = [];
    __deviceRegistryTestHooks.beforePublish = () => {
      staged = fs.readdirSync(store).filter((n) => n.startsWith("flip5.json.tmp."));
      fs.unlinkSync(lockPath());
      fs.writeFileSync(lockPath(), body(process.pid));
    };
    await expect(holdDevice(B, { id: "flip5" }, store)).rejects.toThrow(/nothing was written/);
    expect(staged).toHaveLength(1);
    expect(bytes()).toBe(before);
    expect(fs.existsSync(join(store, staged[0]!))).toBe(false);
  });
});

describe("unavailable records (D10, D11, V3)", () => {
  it("corrupt, unsupported and special records are UNAVAILABLE to every action and in list, never unheld", async () => {
    fs.mkdirSync(store, { recursive: true, mode: 0o700 });
    fs.writeFileSync(recordPath("bad"), "{not json");
    fs.writeFileSync(recordPath("future"), JSON.stringify({ schemaVersion: 2, id: "future" }));
    execFileSync("mkfifo", [recordPath("pipe")]);
    fs.writeFileSync(join(globalDir, "elsewhere.json"), "{}");
    fs.symlinkSync(join(globalDir, "elsewhere.json"), recordPath("link"));
    for (const id of ["bad", "future", "pipe", "link"]) {
      await expect(holdDevice(A, { ...first, id }, store)).rejects.toThrow(new RegExp(`device ${id} is unavailable`));
      await expect(clearDevice(id, "r", "c", store)).rejects.toThrow(/is unavailable/);
      expect(await handleDevice("who", { id }, { storeRoot: store, projectRoot: null })).toMatch(new RegExp(`^${id}: unavailable`));
    }
    const listed = await handleDevice("list", {}, { storeRoot: store, projectRoot: null });
    expect(listed).toContain("bad: unavailable (the record is not JSON)");
    expect(listed).toContain("future: unavailable (unsupported schemaVersion)");
    expect(listed).toContain("pipe: unavailable (the record is not a regular file)");
    expect(listed).toContain("link: unavailable (the record is a symlink)");
    expect(listed).not.toContain(".lock");
  });

  it("W2: a symlinked ancestor of the store is followed once, and the record lands in the real target", async () => {
    const real = join(globalDir, "real-home");
    fs.mkdirSync(real);
    const linked = join(globalDir, "linked-home");
    fs.symlinkSync(real, linked);
    vi.stubEnv("STORYBLOQ_GLOBAL_DIR", linked);
    await handleDevice("hold", { ...first, clientTaskId: A.id }, { projectRoot: null });
    expect(fs.existsSync(join(real, "devices", "flip5.json"))).toBe(true);
    expect(fs.lstatSync(join(real, "devices")).isDirectory()).toBe(true);
  });

  it("W2: the base is canonicalised once, so retargeting the ancestor link mid-operation does not move the write", async () => {
    const [one, two] = [join(globalDir, "one"), join(globalDir, "two")];
    fs.mkdirSync(one);
    fs.mkdirSync(join(two, "devices"), { recursive: true, mode: 0o700 });
    const linked = join(globalDir, "linked-home");
    fs.symlinkSync(one, linked);
    const linkedStore = join(linked, "devices");
    __deviceRegistryTestHooks.beforePublish = () => {
      fs.unlinkSync(linked);
      fs.symlinkSync(two, linked);
    };
    await holdDevice(A, first, linkedStore);
    expect(fs.existsSync(join(one, "devices", "flip5.json"))).toBe(true);
    expect(fs.existsSync(join(two, "devices", "flip5.json"))).toBe(false);
  });

  it("W2: the devices directory replaced after the lock is taken refuses, nothing written", async () => {
    await holdDevice(A, first, store);
    await returnDevice(A, "flip5", "ok", store);
    const before = bytes();
    __deviceRegistryTestHooks.beforePublish = () => {
      fs.renameSync(store, `${store}-old`);
      fs.mkdirSync(store, { mode: 0o700 });
    };
    await expect(holdDevice(B, { id: "flip5" }, store)).rejects.toThrow(/was replaced after the lock was taken; nothing was written/);
    expect(fs.readFileSync(join(`${store}-old`, "flip5.json"), "utf8")).toBe(before);
    expect(fs.existsSync(recordPath())).toBe(false);
  });

  it("a symlinked devices directory is refused", async () => {
    const real = join(globalDir, "real");
    fs.mkdirSync(real);
    fs.symlinkSync(real, store);
    await expect(holdDevice(A, first, store)).rejects.toThrow(/is not a real directory/);
    expect(fs.readdirSync(real)).toEqual([]);
  });
});

describe("V2: bounds", () => {
  it("a record larger than the cap is unavailable however its size was reported", () => {
    fs.mkdirSync(store, { recursive: true });
    fs.writeFileSync(recordPath("big"), "x".repeat(20_000));
    expect(readCapped(recordPath("big"), 16_384)).toMatchObject({ kind: "unavailable", reason: "the record is larger than 16384 bytes" });
  });

  it("a file that grows after fstat still stops at the cap plus one byte", () => {
    fs.mkdirSync(store, { recursive: true });
    const p = recordPath("grow");
    fs.writeFileSync(p, "x".repeat(10));
    __deviceRegistryTestHooks.afterOpen = (opened) => fs.appendFileSync(opened, "y".repeat(100));
    expect(readCapped(p, 64)).toMatchObject({ kind: "unavailable", reason: "the record is larger than 64 bytes" });
  });

  it(`D12: past ${DEVICE_LIST_BUDGET} records, list stops and says at least how many exist`, async () => {
    fs.mkdirSync(store, { recursive: true, mode: 0o700 });
    for (let i = 0; i <= DEVICE_LIST_BUDGET; i++) fs.writeFileSync(recordPath(`d${i}`), "{}");
    const r = listDevices(store);
    expect(r.complete).toBe(false);
    expect(r.entries).toHaveLength(DEVICE_LIST_BUDGET);
    const out = await handleDevice("list", {}, { storeRoot: store, projectRoot: null });
    expect(out).toContain(`List incomplete: stopped after examining ${DEVICE_LIST_BUDGET} directory entries; the entries after them were not examined.`);
  });

  it("W3: the scan budget counts every entry, so a directory of abandoned temps still stops and says so with no device collected", async () => {
    fs.mkdirSync(store, { recursive: true, mode: 0o700 });
    for (let i = 0; i <= DEVICE_SCAN_BUDGET; i++) fs.writeFileSync(join(store, `x.json.tmp.1.${i}`), "");
    const r = listDevices(store);
    expect(r).toMatchObject({ complete: false, examined: DEVICE_SCAN_BUDGET });
    expect(r.entries).toHaveLength(0);
    const out = await handleDevice("list", {}, { storeRoot: store, projectRoot: null });
    expect(out).toContain("No devices were found in the entries examined.");
    expect(out).toContain(`List incomplete: stopped after examining ${DEVICE_SCAN_BUDGET} directory entries; the entries after them were not examined.`);
    expect(out).not.toMatch(/records exist|devices exist/);
  });
});

describe("W4: timestamps", () => {
  const base = { schemaVersion: 1, id: "flip5", kind: "phone", label: "Flip", lastReturn: null, lastClear: null };
  it.each([
    ["control characters in heldSince", { ...base, holder: A, heldSince: "2026-12-07T00:00:00Z\u001b[31mX" }],
    ["a non-ISO heldSince", { ...base, holder: A, heldSince: "yesterday" }],
    ["a holder without heldSince", { ...base, holder: A, heldSince: null }],
    ["heldSince without a holder", { ...base, holder: null, heldSince: "2026-12-07T00:00:00.000Z" }],
  ])("%s is UNAVAILABLE and never echoed", async (_n, record) => {
    fs.mkdirSync(store, { recursive: true, mode: 0o700 });
    fs.writeFileSync(recordPath(), JSON.stringify(record));
    const out = await handleDevice("who", { id: "flip5" }, { storeRoot: store, projectRoot: null });
    expect(out).toBe("flip5: unavailable (the record does not match the device schema)");
    expect(out).not.toContain("\u001b");
    await expect(holdDevice(B, { id: "flip5" }, store)).rejects.toThrow(/is unavailable/);
  });
});

describe("D13 and V6: stored text", () => {
  it.each([
    ["label", { ...first, label: "Phone 35123456789012345" }, /looks like a serial/],
    ["label", { ...first, label: "x".repeat(41) }, /label must be 1 to 40/],
    ["label", { ...first, label: "a@b.co" }, /label must be|looks like an email/],
    ["id", { ...first, id: "p35123456789012345" }, /id looks like a serial/],
    ["id", { ...first, id: "Flip5" }, /id must be/],
  ])("hold refuses a bad %s: %j", async (_f, input, re) => {
    await expect(holdDevice(A, input, store)).rejects.toThrow(re);
    expect(fs.existsSync(recordPath(input.id))).toBe(false);
  });

  it.each([
    ["a newline", "line one\nline two", /check must be 1 to 200/],
    ["over 200", "x".repeat(201), /check must be 1 to 200/],
    ["a serial", "checked IMEI 351234567890123", /check looks like a serial/],
    ["an email", "asked someone@example.com", /check looks like an email/],
  ])("return refuses a check with %s", async (_n, check, re) => {
    await holdDevice(A, first, store);
    await expect(returnDevice(A, "flip5", check, store)).rejects.toThrow(re);
  });

  it("clear applies the same rules to reason", async () => {
    await holdDevice(A, first, store);
    await expect(clearDevice("flip5", "owner x@y.io said so", "ok", store)).rejects.toThrow(/reason looks like an email/);
    await expect(clearDevice("flip5", "IMEI 351234567890123", "ok", store)).rejects.toThrow(/reason looks like a serial/);
  });
});

describe("V4: liveness comes only from the caller's own roster", () => {
  it("hold in A, who in B: liveness unknown; who in A: live, then stale; never stale from absence", async () => {
    const [a, b] = [await project(), await project()];
    const seat = { client: "claude" as const, clientTaskId: A.id };
    expect(handleRosterWrite(a, "start", {}, seat).exitCode).toBe(0);
    await holdDevice(A, first, store);
    const who = (projectRoot: string) => handleDevice("who", { id: "flip5" }, { storeRoot: store, projectRoot });
    expect(await who(b)).toContain("liveness unknown from this checkout");
    expect(await who(b)).not.toContain("stale");
    expect(await who(a)).toContain("holder session is live on this checkout's roster");
    const later = Date.now() + 11 * 60 * 1000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    const staleOut = await who(a);
    expect(staleOut).toContain("holder session is stale on this checkout's roster");
    expect(getDevice("flip5", store)).toMatchObject({ state: "ok", record: { holder: A } });
  });
});

describe("surfaces", () => {
  function tools(root: string) {
    const map = new Map<string, { config: { inputSchema: unknown }; handler: (a: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }> }>();
    registerAllTools({ registerTool(name: string, config: never, handler: never) { map.set(name, { config, handler }); } } as never, root);
    return map.get("storybloq_device")!;
  }

  it("D17: the MCP action enum rejects clear and unknown actions; a refusal is an error envelope", async () => {
    const root = await project();
    const tool = tools(root);
    const schema = toolSchema(tool.config.inputSchema as never) as unknown as { safeParse(v: unknown): { success: boolean } };
    expect(schema.safeParse({ action: "hold" }).success).toBe(true);
    expect(schema.safeParse({ action: "clear" }).success).toBe(false);
    expect(schema.safeParse({ action: "steal" }).success).toBe(false);
    vi.stubEnv("CLAUDE_CODE_SESSION_ID", "");
    vi.stubEnv("CODEX_THREAD_ID", "");
    const reply = await tool.handler({ action: "hold", ...first });
    expect(reply.isError).toBe(true);
    expect(reply.content[0]!.text).toMatch(/^Hold needs a resolved client task id/);
    expect(fs.existsSync(store)).toBe(false);
  });

  it("the MCP tool holds through the machine-wide store", async () => {
    const root = await project();
    const reply = await tools(root).handler({ action: "hold", ...first, clientTaskId: A.id });
    expect(reply.isError).toBeUndefined();
    expect(fs.existsSync(recordPath())).toBe(true);
  });

  it("the CLI clear refuses with an exit status and clears with one", async () => {
    await holdDevice(A, first, store);
    process.chdir(await project());
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => { out.push(String(s)); return true; }) as never);
    const run = (args: string[]) => registerDeviceCommand(yargs().exitProcess(false)).parseAsync(["device", ...args]);
    await run(["clear", "--id", "flip5", "--reason", "crashed"]);
    expect(process.exitCode).not.toBe(0);
    expect(out.join("")).toContain("clear needs check");
    process.exitCode = 0;
    await run(["clear", "--id", "flip5", "--reason", "crashed", "--check", "no runner for 10 s"]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(out.join("")).toContain("Cleared: flip5");
  });
});
