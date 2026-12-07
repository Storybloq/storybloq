/**
 * T-573 slice 1: machine-wide device custody, without permission.
 *
 * One namespace for every checkout on this machine, under the machine-wide
 * Storybloq directory (`storybloqGlobalDir()/devices`), so two sessions in
 * different repositories cannot both hold one physical phone. A record says
 * WHO holds a device (custody), never who MAY (permission waits on the owner's
 * trust anchor). Holders are sessions from the task-identity resolver.
 *
 * Every hold, return and clear reads, decides and replaces inside one lock
 * (the path-based project-lock primitive). The new record is staged and
 * fsynced in a temp file this call created; immediately before the rename the
 * lock is verified as still ours and the devices directory as the one
 * validated, and on any failure only that temp file is removed. A record that
 * cannot be read as a valid record is UNAVAILABLE, never unheld. Reads are
 * capped by a read loop, not by a size check, and the directory scan has a
 * budget over every entry examined.
 *
 * The base is the machine-wide directory canonicalised ONCE with realpath: a
 * symlinked ancestor (a dotfile manager linking ~/.claude, or an overridden
 * STORYBLOQ_GLOBAL_DIR) is a legitimate setup and is followed. Beneath that
 * base, `devices` must be a real directory, never a symlink, and its dev and
 * inode are re-checked under the lock before publication.
 */
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { storybloqGlobalDir } from "./global-config.js";
import { acquireProjectLockAsync, releaseProjectLock, verifyProjectLockOwnership, type ProjectLockHandle } from "./project-lock.js";
import { sanitizeDisplayText } from "./display-text.js";
import { inspectProcessIdentitySync } from "./process-identity.js";
import { CliValidationError } from "../cli/helpers.js";

export const DEVICE_RECORD_MAX_BYTES = 16_384;
export const DEVICE_LIST_BUDGET = 200;
/** W3: directory entries examined per scan, whatever their names; separate from the records returned. */
export const DEVICE_SCAN_BUDGET = 1_000;
export const DEVICE_LOCK_DEADLINE_MS = 5_000;

/** Test-only seams (never set outside tests): a shorter lock deadline and a hook just before publishing. */
export const __deviceRegistryTestHooks: {
  deadlineMs: number | null;
  beforePublish: (() => void) | null;
  afterOpen: ((path: string) => void) | null;
  io: Partial<{ write: typeof fs.writeSync; fsync: typeof fs.fsyncSync; rename: typeof fs.renameSync }>;
} = { deadlineMs: null, beforePublish: null, afterOpen: null, io: {} };
export const DEVICE_KINDS = ["phone", "tablet", "slot", "simulator"] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

const ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const LABEL_RE = /^[A-Za-z0-9 ._-]{1,40}$/;
const SERIAL_RE = /\d{14,}/;
const EMAIL_RE = /[^\s@]+@[^\s@]+/;

function refuse(message: string): never {
  throw new CliValidationError("invalid_input", message);
}

/** V6: the serial-like and email-like refusals apply to every stored text field. */
export function checkStoredText(field: string, value: string, pattern: RegExp, max: number): void {
  if (value.length < 1 || value.length > max || !pattern.test(value)) refuse(`${field} must be 1 to ${max} characters of the allowed set`);
  if (SERIAL_RE.test(value)) refuse(`${field} looks like a serial or IMEI (14 or more digits in a row); use a label, never a serial`);
  if (EMAIL_RE.test(value)) refuse(`${field} looks like an email address; use a label`);
}
const TEXT_RE = /^[^\u0000-\u001f\u007f]{1,200}$/;
export const checkId = (id: string) => checkStoredText("id", id, ID_RE, 64);
const checkLabel = (v: string) => checkStoredText("label", v, LABEL_RE, 40);
const checkNote = (field: string, v: string) => checkStoredText(field, v, TEXT_RE, 200);

const HolderSchema = z.object({ client: z.enum(["claude", "codex"]), id: z.string().min(1).max(128) }).strict();
/** W4: a bounded ISO timestamp as written by new Date().toISOString(). */
const IsoTime = z.string().max(30).regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/).refine((v) => !Number.isNaN(Date.parse(v)));
export type DeviceHolder = z.infer<typeof HolderSchema>;
const RecordSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(ID_RE),
  kind: z.enum(DEVICE_KINDS),
  label: z.string().regex(LABEL_RE),
  holder: HolderSchema.nullable(),
  heldSince: IsoTime.nullable(),
  lastReturn: z.object({ at: IsoTime, by: HolderSchema, check: z.string().max(200) }).strict().nullable(),
  lastClear: z.object({ at: IsoTime, previousHolder: HolderSchema, reason: z.string().max(200), check: z.string().max(200) }).strict().nullable(),
}).strict().refine((r) => (r.holder === null) === (r.heldSince === null), { message: "holder and heldSince must be present together" });
export type DeviceRecord = z.infer<typeof RecordSchema>;

export type DeviceEntry =
  | { readonly id: string; readonly state: "ok"; readonly record: DeviceRecord }
  | { readonly id: string; readonly state: "unavailable"; readonly reason: string };

/** Where the registry lives; tests inject `root`, production uses the machine-wide directory. */
export function deviceStoreRoot(): string {
  return join(storybloqGlobalDir(), "devices");
}

function lstatKind(path: string): "absent" | "dir" | "other" {
  try {
    const st = fs.lstatSync(path);
    return st.isDirectory() && !st.isSymbolicLink() ? "dir" : "other";
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw err;
  }
}

interface StoreDir { readonly root: string; readonly dev: number; readonly ino: number }

/**
 * W2: canonicalise the base (the parent of `root`) once with realpath, then
 * require `devices` beneath it to be a real directory. Returns null when the
 * store is absent and `create` is false.
 */
function ensureStore(root: string, create: boolean): StoreDir | null {
  let base = dirname(root);
  if (lstatKind(base) === "absent") {
    if (!create) return null;
    fs.mkdirSync(base, { mode: 0o700, recursive: true });
  }
  try {
    base = fs.realpathSync(base);
  } catch {
    refuse(`${sanitizeDisplayText(base, 200)} cannot be resolved; device custody needs a readable machine-wide directory`);
  }
  if (!fs.statSync(base).isDirectory()) refuse(`${sanitizeDisplayText(base, 200)} is not a directory`);
  const devices = join(base, basename(root));
  let kind = lstatKind(devices);
  if (kind === "other") refuse(`${sanitizeDisplayText(devices, 200)} is not a real directory; device custody refuses symlinks and files here`);
  if (kind === "absent") {
    if (!create) return null;
    fs.mkdirSync(devices, { mode: 0o700 });
    kind = lstatKind(devices);
    if (kind !== "dir") refuse(`${sanitizeDisplayText(devices, 200)} could not be created as a real directory`);
  }
  const st = fs.lstatSync(devices);
  return { root: devices, dev: st.dev, ino: st.ino };
}

/** null while `dir` is still the real directory validated; else the refusal reason. */
function storeChanged(dir: StoreDir): string | null {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir.root);
  } catch {
    return `${dir.root} disappeared`;
  }
  return st.isSymbolicLink() || !st.isDirectory() || st.dev !== dir.dev || st.ino !== dir.ino ? `${dir.root} was replaced` : null;
}

/** V2: a read loop capped at max plus one byte; growth past the cap is overflow, never truncation. */
export function readCapped(path: string, max: number): { kind: "absent" } | { kind: "ok"; text: string } | { kind: "unavailable"; reason: string } {
  let fd: number;
  try {
    fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "absent" };
    return { kind: "unavailable", reason: code === "ELOOP" ? "the record is a symlink" : `unreadable (${code ?? "error"})` };
  }
  try {
    if (!fs.fstatSync(fd).isFile()) return { kind: "unavailable", reason: "the record is not a regular file" };
    __deviceRegistryTestHooks.afterOpen?.(path);
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (;;) {
      const r = fs.readSync(fd, buf, n, buf.length - n, null);
      if (r <= 0) break;
      n += r;
      if (n > max) return { kind: "unavailable", reason: `the record is larger than ${max} bytes` };
    }
    return { kind: "ok", text: buf.subarray(0, n).toString("utf-8") };
  } catch (err) {
    return { kind: "unavailable", reason: `unreadable (${(err as NodeJS.ErrnoException).code ?? "error"})` };
  } finally {
    fs.closeSync(fd);
  }
}

function readEntry(root: string, id: string): DeviceEntry | null {
  const read = readCapped(join(root, `${id}.json`), DEVICE_RECORD_MAX_BYTES);
  if (read.kind === "absent") return null;
  if (read.kind === "unavailable") return { id, state: "unavailable", reason: read.reason };
  let json: unknown;
  try {
    json = JSON.parse(read.text);
  } catch {
    return { id, state: "unavailable", reason: "the record is not JSON" };
  }
  if (typeof json === "object" && json !== null && (json as { schemaVersion?: unknown }).schemaVersion !== 1) {
    return { id, state: "unavailable", reason: "unsupported schemaVersion" };
  }
  const parsed = RecordSchema.safeParse(json);
  if (!parsed.success || parsed.data.id !== id) return { id, state: "unavailable", reason: "the record does not match the device schema" };
  return { id, state: "ok", record: parsed.data };
}

/**
 * V2/V3/W3: enumerate without following, with a scan budget over EVERY entry
 * examined (abandoned temps included) and a separate budget of records
 * returned. Lock and temp files are never records; anything named `<id>.json`
 * that is not a valid record is listed UNAVAILABLE rather than skipped.
 */
export function listDevices(root = deviceStoreRoot()): { entries: DeviceEntry[]; complete: boolean; examined: number } {
  const store = ensureStore(root, false);
  if (!store) return { entries: [], complete: true, examined: 0 };
  const dir = fs.opendirSync(store.root);
  const ids: string[] = [];
  let complete = true;
  let examined = 0;
  try {
    for (;;) {
      if (examined >= DEVICE_SCAN_BUDGET) {
        if (dir.readSync() !== null) complete = false;
        break;
      }
      const e = dir.readSync();
      if (e === null) break;
      examined++;
      const m = /^([a-z][a-z0-9_-]{0,63})\.json$/.exec(e.name);
      if (!m) continue;
      if (ids.length >= DEVICE_LIST_BUDGET) {
        complete = false;
        examined--; // this entry is neither listed nor counted as examined
        break;
      }
      ids.push(m[1]!);
    }
  } finally {
    dir.closeSync();
  }
  ids.sort();
  return { entries: ids.map((id) => readEntry(store.root, id) ?? { id, state: "unavailable", reason: "the record vanished while listing" }), complete, examined };
}

export function getDevice(id: string, root = deviceStoreRoot()): DeviceEntry | null {
  checkId(id);
  const store = ensureStore(root, false);
  return store ? readEntry(store.root, id) : null;
}

/** V1: keep the primitive's distinctions; name the manual step for the unrecoverable cases. */
function lockFailure(lockPath: string, err: unknown): never {
  const shown = sanitizeDisplayText(lockPath, 300);
  const message = err instanceof Error ? err.message : String(err);
  if (/is stuck/.test(message)) {
    refuse(`device registry lock: an abandoned steal lock blocks it. Confirm no storybloq device command is running, then remove ${sanitizeDisplayText(`${lockPath}-steal`, 300)} by hand`);
  }
  if (/legacy-format lock/.test(message)) refuse(`device registry lock: ${sanitizeDisplayText(message, 400)}`);
  if (/Timed out/.test(message)) {
    const owner = lockOwner(lockPath);
    if (owner === "alive") refuse(`device registry busy: another live storybloq process holds ${shown}; retry shortly`);
    const who = owner === "dead" ? "a process that has exited but could not be reclaimed" : "a process whose identity cannot be confirmed";
    refuse(`device registry lock held by ${who}. Confirm no storybloq device command is running, then remove ${shown} by hand`);
  }
  refuse(`device registry lock failed: ${sanitizeDisplayText(message, 300)}`);
}

function lockOwner(lockPath: string): "alive" | "dead" | "unknown" {
  const read = readCapped(lockPath, 4_096);
  if (read.kind !== "ok") return "unknown";
  try {
    const body = JSON.parse(read.text) as { pid?: unknown; processSignature?: unknown; pinnedSignature?: unknown };
    if (!Number.isInteger(body.pid) || (body.pid as number) <= 0) return "unknown";
    return inspectProcessIdentitySync(body.pid as number, typeof body.processSignature === "string" ? body.processSignature : null, body.pinnedSignature);
  } catch {
    return "unknown";
  }
}

const TEMP_FLAGS = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW;

/** Remove `path` only while it is still the temp file this call created (the T-569 removeOwn rule). */
function removeOwnTemp(path: string, own: { dev: number; ino: number }): void {
  try {
    const st = fs.lstatSync(path);
    if (st.isFile() && st.dev === own.dev && st.ino === own.ino) fs.unlinkSync(path);
  } catch {
    /* gone already, or unreadable: never remove what is not provably ours */
  }
}

/**
 * W1: stage and fsync the record in a temp file this call created, then,
 * immediately before the rename, verify the lock and the directory identity.
 */
function publishRecord(store: StoreDir, handle: ProjectLockHandle, record: DeviceRecord): void {
  const io = { write: fs.writeSync, fsync: fs.fsyncSync, rename: fs.renameSync, ...__deviceRegistryTestHooks.io };
  const target = join(store.root, `${record.id}.json`);
  const temp = `${target}.tmp.${process.pid}.${randomUUID()}`;
  const data = Buffer.from(`${JSON.stringify(record, null, 2)}\n`, "utf-8");
  let own: { dev: number; ino: number } | null = null;
  let renamed = false;
  try {
    const fd = fs.openSync(temp, TEMP_FLAGS, 0o600);
    try {
      const st = fs.fstatSync(fd);
      own = { dev: st.dev, ino: st.ino };
      // AA1: loop until every byte is written; a write that makes no progress refuses.
      let off = 0;
      while (off < data.length) {
        const n = io.write(fd, data, off, data.length - off, off);
        if (!(n > 0)) refuse("writing the device record made no progress; nothing was published");
        off += n;
      }
      io.fsync(fd);
    } finally {
      fs.closeSync(fd);
    }
    __deviceRegistryTestHooks.beforePublish?.();
    const changed = storeChanged(store);
    if (changed) refuse(`device registry directory ${sanitizeDisplayText(changed, 300)} after the lock was taken; nothing was written`);
    if (!verifyProjectLockOwnership(handle)) refuse("device registry lock was lost before publishing; nothing was written");
    io.rename(temp, target);
    renamed = true;
  } finally {
    // AA2: whatever failed after the temp was identified, remove only this call's temp.
    if (own && !renamed) removeOwnTemp(temp, own);
  }
  try {
    const dfd = fs.openSync(store.root, fs.constants.O_RDONLY);
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch {
    /* directory fsync is best-effort on platforms that refuse it */
  }
}

async function underLock<T>(root: string, fn: (store: StoreDir, publish: (record: DeviceRecord) => Promise<void>) => Promise<T>): Promise<T> {
  const store = ensureStore(root, true)!;
  const lockPath = join(store.root, ".lock");
  let handle: ProjectLockHandle;
  try {
    handle = await acquireProjectLockAsync(lockPath, { deadlineMs: __deviceRegistryTestHooks.deadlineMs ?? DEVICE_LOCK_DEADLINE_MS });
  } catch (err) {
    lockFailure(lockPath, err);
  }
  try {
    const changed = storeChanged(store);
    if (changed) refuse(`device registry directory ${sanitizeDisplayText(changed, 300)} before the lock was taken; nothing was written`);
    return await fn(store, async (record) => publishRecord(store, handle, record));
  } finally {
    releaseProjectLock(handle);
  }
}

/** A holder shown without its full id: the first 8 characters of an id of 12 or more, else its length. */
export function shownHolder(h: DeviceHolder): string {
  return h.id.length >= 12 ? `${h.client}:${sanitizeDisplayText(h.id.slice(0, 8), 8)}...` : `${h.client}:(short id, ${h.id.length} characters)`;
}
const same = (a: DeviceHolder | null, b: DeviceHolder) => a !== null && a.client === b.client && a.id === b.id;
const usable = (e: DeviceEntry | null, id: string): DeviceRecord | null => {
  if (e === null) return null;
  if (e.state === "unavailable") refuse(`device ${id} is unavailable (${e.reason}); inspect it by hand, nothing was changed`);
  return e.record;
};

export interface HoldInput { id: string; kind?: DeviceKind; label?: string }

export async function holdDevice(actor: DeviceHolder | null, input: HoldInput, root = deviceStoreRoot(), now = new Date().toISOString()): Promise<{ record: DeviceRecord; changed: boolean }> {
  if (!actor) refuse("Hold needs a resolved client task id; none was resolved (pass clientTaskId)");
  checkId(input.id);
  if (input.label !== undefined) checkLabel(input.label);
  return underLock(root, async (store, publish) => {
    const existing = usable(readEntry(store.root, input.id), input.id);
    if (existing) {
      if ((input.kind !== undefined && input.kind !== existing.kind) || (input.label !== undefined && input.label !== existing.label)) {
        refuse(`device ${input.id} is registered as ${existing.kind} "${sanitizeDisplayText(existing.label, 40)}"; a different kind or label is refused`);
      }
      if (same(existing.holder, actor)) return { record: existing, changed: false };
      if (existing.holder) refuse(`device ${input.id} is held by ${shownHolder(existing.holder)} since ${sanitizeDisplayText(existing.heldSince ?? "", 30)}; it must be returned first`);
      const record: DeviceRecord = { ...existing, holder: { client: actor.client, id: actor.id }, heldSince: now };
      await publish(record);
      return { record, changed: true };
    }
    if (input.kind === undefined || input.label === undefined) refuse(`device ${input.id} is not registered; a first hold needs kind and label`);
    const record: DeviceRecord = { schemaVersion: 1, id: input.id, kind: input.kind, label: input.label, holder: { client: actor.client, id: actor.id }, heldSince: now, lastReturn: null, lastClear: null };
    await publish(record);
    return { record, changed: true };
  });
}

export async function returnDevice(actor: DeviceHolder | null, id: string, check: string | undefined, root = deviceStoreRoot(), now = new Date().toISOString()): Promise<DeviceRecord> {
  if (!actor) refuse("Return needs a resolved client task id; none was resolved (pass clientTaskId)");
  checkId(id);
  if (check === undefined) refuse("Return needs check: a short description of the verification done (for example, no runner process for 10 s)");
  checkNote("check", check);
  return underLock(root, async (store, publish) => {
    const existing = usable(readEntry(store.root, id), id);
    if (!existing) refuse(`no device ${id} is registered`);
    if (!existing.holder) refuse(`device ${id} is not held; nothing to return`);
    if (!same(existing.holder, actor)) refuse(`device ${id} is held by ${shownHolder(existing.holder)}, not by the caller; only the holder returns it`);
    const record: DeviceRecord = { ...existing, holder: null, heldSince: null, lastReturn: { at: now, by: existing.holder, check } };
    await publish(record);
    return record;
  });
}

/** CLI only: a human clears a holder that will never return the device. */
export async function clearDevice(id: string, reason: string, check: string, root = deviceStoreRoot(), now = new Date().toISOString()): Promise<DeviceRecord> {
  checkId(id);
  checkNote("reason", reason);
  checkNote("check", check);
  return underLock(root, async (store, publish) => {
    const existing = usable(readEntry(store.root, id), id);
    if (!existing) refuse(`no device ${id} is registered`);
    if (!existing.holder) refuse(`device ${id} is not held; nothing to clear`);
    const record: DeviceRecord = { ...existing, holder: null, heldSince: null, lastClear: { at: now, previousHolder: existing.holder, reason, check } };
    await publish(record);
    return record;
  });
}

/** V4: liveness only from the caller's own project roster; absence proves nothing. */
export type Liveness = "live" | "stale" | "terminal" | "unknown";
export function holderLiveness(holder: DeviceHolder, seats: readonly { client: string; clientTaskId: string; agentId: string | null; state: string; stale: boolean }[]): Liveness {
  const seat = seats.find((s) => s.client === holder.client && s.clientTaskId === holder.id && s.agentId === null);
  if (!seat) return "unknown";
  if (seat.state !== "running") return "terminal";
  return seat.stale ? "stale" : "live";
}

export function describeEntry(e: DeviceEntry, liveness?: Liveness): string {
  if (e.state === "unavailable") return `${e.id}: unavailable (${sanitizeDisplayText(e.reason, 120)})`;
  const r = e.record;
  const what = `${r.id} (${r.kind}, "${sanitizeDisplayText(r.label, 40)}")`;
  if (!r.holder) return `${what}: registered, not held`;
  const live = liveness === undefined ? "" : liveness === "unknown" ? "; liveness unknown from this checkout" : `; holder session is ${liveness} on this checkout's roster`;
  return `${what}: held by ${shownHolder(r.holder)} since ${sanitizeDisplayText(r.heldSince ?? "", 30)}${live}`;
}
