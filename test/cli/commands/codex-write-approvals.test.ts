/** ISS-1489 (H1, K2): setup --client codex --approve-writes / --revoke-writes. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { applyCodexWriteApprovals, handleSetup, CODEX_READ_ONLY_APPROVAL_TOOLS } from "../../../src/cli/commands/setup-skill.js";
import { CODEX_APPROVABLE_WRITE_TOOLS, CODEX_NEVER_PREAPPROVED_TOOLS, CODEX_UNLISTED_READ_TOOLS, CODEX_WRITE_RESIDUALS } from "../../../src/core/codex-approval-classes.js";

let dir: string;
let cfg: string;
let out: string[];
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "codex-writes-"));
  // Never let a regressed guard reach the real machine: every setup call in
  // this file sees a scratch HOME and CODEX_HOME.
  vi.stubEnv("HOME", dir);
  vi.stubEnv("CODEX_HOME", join(dir, ".codex"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", join(dir, ".claude"));
  cfg = join(dir, "config.toml");
  out = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => { out.push(String(s)); return true; }) as never);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = undefined;
  await rm(dir, { recursive: true, force: true });
});
const tools = async () => ((parse(await readFile(cfg, "utf-8")) as any).mcp_servers?.storybloq?.tools ?? {}) as Record<string, { approval_mode?: string }>;
const approved = async () => Object.entries(await tools()).filter(([, v]) => v.approval_mode === "approve").map(([k]) => k).sort();

describe("ISS-1489: --approve-writes", () => {
  it("approves exactly the reviewed class-2 list, never class 3 or class R, leaves another server alone, and is idempotent", async () => {
    await writeFile(cfg, `# mine\n[mcp_servers.other.tools.storybloq_land]\napproval_mode = "approve"\n`);
    expect(await applyCodexWriteApprovals("approve", cfg)).toBe("updated");
    expect(await approved()).toEqual([...CODEX_APPROVABLE_WRITE_TOOLS].sort());
    for (const t of [...Object.keys(CODEX_NEVER_PREAPPROVED_TOOLS), ...CODEX_UNLISTED_READ_TOOLS, ...CODEX_READ_ONLY_APPROVAL_TOOLS]) expect((await tools())[t], t).toBeUndefined();
    const text = await readFile(cfg, "utf-8");
    expect(text.startsWith(`# mine\n[mcp_servers.other.tools.storybloq_land]\napproval_mode = "approve"\n`)).toBe(true);
    expect(await applyCodexWriteApprovals("approve", cfg)).toBe("exists");
    expect(await readFile(cfg, "utf-8")).toBe(text);
    expect(out.join("")).toContain("Undo with storybloq setup --client codex --revoke-writes.");
    // The residuals are stated where the user opts in.
    expect(out.join("")).toContain("What this pre-approves, beyond writing Storybloq's own records:");
    for (const line of CODEX_WRITE_RESIDUALS) expect(out.join("")).toContain(`    - ${line}\n`);
  });

  it("keeps a user's explicit setting and names it", async () => {
    await writeFile(cfg, `[mcp_servers.storybloq.tools.storybloq_ticket_update]\napproval_mode = "prompt"\n`);
    await applyCodexWriteApprovals("approve", cfg);
    expect((await tools()).storybloq_ticket_update).toEqual({ approval_mode: "prompt" });
    expect(out.join("")).toContain('kept your setting: storybloq_ticket_update approval_mode = "prompt"');
  });
});

describe("ISS-1489: --revoke-writes", () => {
  it("revoke and a default read-only setup print no residual block", async () => {
    await applyCodexWriteApprovals("revoke", cfg);
    const { ensureCodexToolApprovals } = await import("../../../src/cli/commands/setup-skill.js");
    await ensureCodexToolApprovals(cfg);
    expect(out.join("")).not.toContain("What this pre-approves");
  });

  it("removes only class-2 approve; read-only and user-set class-3 approvals and other keys stay", async () => {
    await applyCodexWriteApprovals("approve", cfg);
    const extra = `\n[mcp_servers.storybloq.tools.storybloq_status]\napproval_mode = "approve"\n\n[mcp_servers.storybloq.tools.storybloq_land]\napproval_mode = "approve"\n`;
    await writeFile(cfg, (await readFile(cfg, "utf-8")) + extra);
    expect(await applyCodexWriteApprovals("revoke", cfg)).toBe("updated");
    expect(await approved()).toEqual(["storybloq_land", "storybloq_status"]);
    expect(out.join("")).not.toContain("INCOMPLETE");
  });

  it("K2: with a server default of approve, says revocation is INCOMPLETE and prints the manual prompt lines, writing none", async () => {
    await writeFile(cfg, `[mcp_servers.storybloq]\ndefault_tools_approval_mode = "approve"\n\n[mcp_servers.storybloq.tools.storybloq_note_create]\napproval_mode = "approve"\n\n[mcp_servers.storybloq.tools.storybloq_note_update]\napproval_mode = "prompt"\n`);
    await applyCodexWriteApprovals("revoke", cfg);
    const text = out.join("");
    expect(text).toContain("Revocation is INCOMPLETE");
    expect(text).toContain('[mcp_servers.storybloq.tools.storybloq_note_create]\n    approval_mode = "prompt"');
    expect(text).not.toContain('[mcp_servers.storybloq.tools.storybloq_note_update]\n    approval_mode = "prompt"');
    // The claim matches the effective result: every class-2 tool without an explicit non-approve value is still approved by the default.
    const doc = parse(await readFile(cfg, "utf-8")) as any;
    const effective = CODEX_APPROVABLE_WRITE_TOOLS.filter((t) => (doc.mcp_servers.storybloq.tools?.[t]?.approval_mode ?? doc.mcp_servers.storybloq.default_tools_approval_mode) === "approve");
    expect(text).toContain(`still approves ${effective.length} write tools`);
    expect(await readFile(cfg, "utf-8")).not.toMatch(/approval_mode = "prompt"[\s\S]*approval_mode = "prompt"/);
  });
});

describe("ISS-1489: flag guards", () => {
  it("refuses the flags with --client claude and the two together, writing nothing", async () => {
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    await handleSetup({ client: "claude", approveWrites: true });
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    await handleSetup({ client: "codex", approveWrites: true, revokeWrites: true });
    expect(process.exitCode).toBe(1);
    expect(existsSync(cfg)).toBe(false);
    expect(existsSync(join(dir, ".claude"))).toBe(false);
    expect(existsSync(join(dir, ".codex"))).toBe(false);
  });
});
