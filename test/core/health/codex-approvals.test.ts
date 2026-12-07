/** ISS-1489 (H2, H3, K4): the codex-approvals health check, on stub homes. */
import { describe, expect, it } from "vitest";
import { checkCodexApprovals, NOT_CHECKED } from "../../../src/core/health/codex-approvals.js";
import { planApprovalEdit } from "../../../src/core/codex-approval-edit.js";
import { CODEX_APPROVABLE_WRITE_TOOLS } from "../../../src/core/codex-approval-classes.js";
import { ctxFor, stubDeps, HOME } from "./stub-deps.js";

const CFG = `${HOME}/.codex/config.toml`;
const N = CODEX_APPROVABLE_WRITE_TOOLS.length;
const T = "storybloq_ticket_update";
const run = (text: string | undefined, client: "claude" | "codex" = "claude", env: Record<string, string> = {}, path = CFG) =>
  checkCodexApprovals(ctxFor({ client }), stubDeps({ env, files: text === undefined ? {} : { [path]: text } }));
const approvedAll = (base: string) => { const r = planApprovalEdit(base, CODEX_APPROVABLE_WRITE_TOOLS, "approve"); if (!r.ok) throw new Error(r.message); return r.next; };

describe("ISS-1489: codex-approvals", () => {
  it("H1: no config outside Codex skips", async () => {
    expect((await run(undefined)).status).toBe("skip");
  });

  it("H2: top-level never with writes unapproved advises, names the scope, the fix and the unchecked layers", async () => {
    const c = await run(`approval_policy = "never"\n`);
    expect(c.status).toBe("advise");
    expect(c.advice).toContain(`A Codex run using top level will refuse Storybloq writes: approval policy is never and ${N} write tools need approval`);
    expect(c.advice).toContain("storybloq setup --client codex --approve-writes");
    expect(c.advice).toContain(NOT_CHECKED);
  });

  it("H3: a profile with never advises naming that profile; a profile with another policy does not", async () => {
    const c = await run(`approval_policy = "on-request"\n[profiles.ci]\napproval_policy = "never"\n[profiles.dev]\napproval_policy = "on-request"\n`);
    expect(c.status).toBe("advise");
    expect(c.advice).toContain("A Codex run using profile ci will refuse");
    expect(c.advice).not.toContain("profile dev");
    expect(c.advice).not.toContain("top level");
  });

  it("H4: after --approve-writes it is ok; no never scope is ok", async () => {
    expect((await run(approvedAll(`approval_policy = "never"\n`))).status).toBe("ok");
    expect((await run(`approval_policy = "on-request"\n`)).status).toBe("ok");
  });

  it("H5/K4: a per-tool prompt beats a server default of approve, and is reported as an explicit setting, not a missing approval", async () => {
    const c = await run(`approval_policy = "never"\n[mcp_servers.storybloq]\ndefault_tools_approval_mode = "approve"\n[mcp_servers.storybloq.tools.${T}]\napproval_mode = "prompt"\n`);
    expect(c.status).toBe("advise");
    expect(c.advice).toContain("and 1 write tools need approval");
    expect(c.advice).toContain(`${T} = prompt`);
    expect(c.advice).not.toContain("have no approval");
  });

  it("H6: disabled tools and tools outside enabled_tools are not counted", async () => {
    const off = await run(`approval_policy = "never"\n[mcp_servers.storybloq]\ndisabled_tools = ["${T}"]\n`);
    expect(off.advice).toContain(`and ${N - 1} write tools need approval`);
    const only = await run(`approval_policy = "never"\n[mcp_servers.storybloq]\nenabled_tools = ["${T}", "storybloq_status"]\n`);
    expect(only.advice).toContain("and 1 write tools need approval");
  });

  it("H7: an unparsable or unreadable config is error unknown, never ok", async () => {
    for (const c of [await run(`approval_policy = \n`), await checkCodexApprovals(ctxFor(), stubDeps({ files: { [CFG]: { kind: "indeterminate", reason: "EACCES" } } }))]) {
      expect(c.status).toBe("error");
      expect(c.detail.reason).toBe("unknown");
    }
  });

  it("reads the config where setup writes it: CODEX_HOME wins over ~/.codex", async () => {
    const c = await run(`approval_policy = "never"\n`, "claude", { CODEX_HOME: "/elsewhere" }, "/elsewhere/config.toml");
    expect(c.status).toBe("advise");
    expect(c.detail.path).toBe("/elsewhere/config.toml");
  });
});
