/** T-573 slice 1: `storybloq device <action>` and the storybloq_device MCP tool share this handler. */
import { ownerTaskForCurrentClient } from "../../autonomous/client-profile.js";
import { readRoster } from "../../core/roster.js";
import {
  clearDevice,
  describeEntry,
  deviceStoreRoot,
  getDevice,
  holdDevice,
  holderLiveness,
  listDevices,
  returnDevice,
  DEVICE_KINDS,
  type DeviceKind,
  type Liveness,
} from "../../core/device-registry.js";
import { CliValidationError } from "../helpers.js";

export const DEVICE_ACTIONS = ["hold", "return", "who", "list", "clear"] as const;
export type DeviceAction = (typeof DEVICE_ACTIONS)[number];

export interface DeviceArgs {
  readonly id?: string;
  readonly kind?: string;
  readonly label?: string;
  readonly check?: string;
  readonly reason?: string;
  readonly clientTaskId?: string;
}

export interface DeviceDeps {
  /** The device store; tests inject a temporary one. */
  readonly storeRoot?: string;
  /** The caller's project, for roster liveness; null outside a project. */
  readonly projectRoot: string | null;
}

function need(value: string | undefined, field: string, action: string): string {
  if (value === undefined || value === "") throw new CliValidationError("invalid_input", `${action} needs ${field}`);
  return value;
}

/** Returns the text reply; throws CliValidationError on any refusal. */
export async function handleDevice(action: DeviceAction, args: DeviceArgs, deps: DeviceDeps): Promise<string> {
  const root = deps.storeRoot ?? deviceStoreRoot();
  const liveness = (holder: { client: string; id: string }): Liveness => {
    if (!deps.projectRoot) return "unknown";
    try {
      return holderLiveness(holder as never, readRoster(deps.projectRoot).seats);
    } catch {
      return "unknown";
    }
  };
  switch (action) {
    case "hold": {
      const kind = args.kind;
      if (kind !== undefined && !(DEVICE_KINDS as readonly string[]).includes(kind)) {
        throw new CliValidationError("invalid_input", `kind must be one of ${DEVICE_KINDS.join(", ")}`);
      }
      const { record, changed } = await holdDevice(ownerTaskForCurrentClient(args.clientTaskId), { id: need(args.id, "id", "hold"), kind: kind as DeviceKind | undefined, label: args.label }, root);
      return `${changed ? "Held" : "Already held by the caller"}: ${describeEntry({ id: record.id, state: "ok", record })}`;
    }
    case "return": {
      const record = await returnDevice(ownerTaskForCurrentClient(args.clientTaskId), need(args.id, "id", "return"), args.check, root);
      return `Returned: ${describeEntry({ id: record.id, state: "ok", record })}`;
    }
    case "clear": {
      const record = await clearDevice(need(args.id, "id", "clear"), need(args.reason, "reason", "clear"), need(args.check, "check", "clear"), root);
      return `Cleared: ${describeEntry({ id: record.id, state: "ok", record })}`;
    }
    case "who": {
      const id = need(args.id, "id", "who");
      const entry = getDevice(id, root);
      if (!entry) return `no device ${id} is registered`;
      return describeEntry(entry, entry.state === "ok" && entry.record.holder ? liveness(entry.record.holder) : undefined);
    }
    case "list": {
      const { entries, complete, examined } = listDevices(root);
      const lines = entries.map((e) => `- ${describeEntry(e, e.state === "ok" && e.record.holder ? liveness(e.record.holder) : undefined)}`);
      if (entries.length === 0) lines.push(complete ? "No devices are registered on this machine." : "No devices were found in the entries examined.");
      if (!complete) lines.push(`List incomplete: stopped after examining ${examined} directory entries; the entries after them were not examined.`);
      return lines.join("\n");
    }
  }
}
