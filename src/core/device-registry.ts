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
 * (the path-based project-lock primitive), and verifies the lock is still
 * ours immediately before publishing. A record that cannot be read as a valid
 * record is UNAVAILABLE, never unheld. Reads are capped by a read loop, not by
 * a size check, and the directory is enumerated with an entry budget.
 */
import * as fs from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { storybloqGlobalDir } from "./global-config.js";
import { acquireProjectLockAsync, releaseProjectLock, verifyProjectLockOwnership, type ProjectLockHandle } from "./project-lock.js";
import { durableWrite } from "../bus/io.js";
import { sanitizeDisplayText } from "./display-text.js";
import { inspectProcessIdentitySync } from "./process-identity.js";
import { CliValidationError } from "../cli/helpers.js";

export const DEVICE_RECORD_MAX_BYTES = 16_384;
export const DEVICE_LIST_BUDGET = 200;
export const DEVICE_LOCK_DEADLINE_MS = 5_000;

/** Test-only seams (never set outside tests): a shorter lock deadline and a hook just before publishing. */
export const __deviceRegistryTestHooks: { deadlineMs: number | null; beforePublish: (() => void) | null; afterOpen: ((path: string) => void) | null } = { deadlineMs: null, beforePublish: null, afterOpen: null };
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
export type DeviceHolder = z.infer<typeof HolderSchema>;
const RecordSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(ID_RE),
  kind: z.enum(DEVICE_KINDS),
  label: z.string().regex(LABEL_RE),
  holder: HolderSchema.nullable(),
  heldSince: z.string().nullable(),
  lastReturn: z.object({ at: z.string(), by: HolderSchema, check: z.string().max(200) }).strict().nullable(),
  lastClear: z.object({ at: z.string(), previousHolder: HolderSchema, reason: z.string().max(200), check: z.string().max(200) }).strict().nullable(),
}).strict();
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

/** Each directory component must be a real directory; created 0700 when missing (only when `create`). */
function ensureStore(root: string, create: boolean): boolean {
  const parent = join(root, "..");
  for (const dir of [parent, root]) {
    const kind = lstatKind(dir);
    if (kind === "other") refuse(`${sanitizeDisplayText(dir, 200)} is not a real directory; device custody refuses symlinks and files here`);
    if (kind === "absent") {
      if (!create) return false;
      fs.mkdirSync(dir, { mode: 0o700, recursive: dir === parent });
      if (lstatKind(dir) !== "dir") refuse(`${sanitizeDisplayText(dir, 200)} could not be created as a real directory`);
    }
  }
  return true;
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
 * V2/V3: enumerate with an entry budget, never following, and classify each
 * candidate. Lock and temp files are excluded; anything else named `<id>.json`
 * that is not a valid record is listed UNAVAILABLE rather than skipped.
 */
export function listDevices(root = deviceStoreRoot()): { entries: DeviceEntry[]; complete: boolean; seen: number } {
  if (!ensureStore(root, false)) return { entries: [], complete: true, seen: 0 };
  const dir = fs.opendirSync(root);
  const ids: string[] = [];
  let complete = true;
  try {
    for (let e = dir.readSync(); e !== null; e = dir.readSync()) {
      const m = /^([a-z][a-z0-9_-]{0,63})\.json$/.exec(e.name);
      if (!m) continue;
      if (ids.length >= DEVICE_LIST_BUDGET) {
        complete = false;
        break;
      }
      ids.push(m[1]!);
    }
  } finally {
    dir.closeSync();
  }
  ids.sort();
  return { entries: ids.map((id) => readEntry(root, id) ?? { id, state: "unavailable", reason: "the record vanished while listing" }), complete, seen: ids.length };
}

export function getDevice(id: string, root = deviceStoreRoot()): DeviceEntry | null {
  checkId(id);
  if (!ensureStore(root, false)) return null;
  return readEntry(root, id);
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

async function underLock<T>(root: string, fn: (publish: (record: DeviceRecord) => Promise<void>) => Promise<T>): Promise<T> {
  ensureStore(root, true);
  const lockPath = join(root, ".lock");
  let handle: ProjectLockHandle;
  try {
    handle = await acquireProjectLockAsync(lockPath, { deadlineMs: __deviceRegistryTestHooks.deadlineMs ?? DEVICE_LOCK_DEADLINE_MS });
  } catch (err) {
    lockFailure(lockPath, err);
  }
  try {
    return await fn(async (record) => {
      __deviceRegistryTestHooks.beforePublish?.();
      if (!verifyProjectLockOwnership(handle)) refuse("device registry lock was lost before publishing; nothing was written");
      const target = join(root, `${record.id}.json`);
      await durableWrite(target, `${JSON.stringify(record, null, 2)}\n`);
      fs.chmodSync(target, 0o600);
    });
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
  return underLock(root, async (publish) => {
    const existing = usable(readEntry(root, input.id), input.id);
    if (existing) {
      if ((input.kind !== undefined && input.kind !== existing.kind) || (input.label !== undefined && input.label !== existing.label)) {
        refuse(`device ${input.id} is registered as ${existing.kind} "${sanitizeDisplayText(existing.label, 40)}"; a different kind or label is refused`);
      }
      if (same(existing.holder, actor)) return { record: existing, changed: false };
      if (existing.holder) refuse(`device ${input.id} is held by ${shownHolder(existing.holder)} since ${existing.heldSince}; it must be returned first`);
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
  return underLock(root, async (publish) => {
    const existing = usable(readEntry(root, id), id);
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
  return underLock(root, async (publish) => {
    const existing = usable(readEntry(root, id), id);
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
  return `${what}: held by ${shownHolder(r.holder)} since ${r.heldSince}${live}`;
}
