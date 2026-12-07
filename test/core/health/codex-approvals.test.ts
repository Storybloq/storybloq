/** ISS-1489 (H2, H3, K4): the codex-approvals health check, on stub homes. */
import { describe, expect, it } from "vitest";
import { checkCodexApprovals, NOT_CHECKED } from "../../../src/core/health/codex-approvals.js";
import { planApprovalEdit } from "../../../src/core/codex-approval-edit.js";
import { CODEX_APPROVABLE_WRITE_TOOLS } from "../../../src/core/codex-approval-classes.js";
import { ctxFor, stubDeps, HOME } from "./stub-deps.js";

const CFG = `${HOME}/.codex/config.toml`;
const N = CODEX_APPROVABLE_WRITE_TOOLS.length;
/** A registered storybloq server, as setup writes it. */
const REG = `[mcp_servers.storybloq]\ncommand = "storybloq"\n`;
const T = "storybloq_ticket_update";
const run = (text: string | undefined, client: "claude" | "codex" = "claude", env: Record<string, string> = {}, path = CFG) =>
  checkCodexApprovals(ctxFor({ client }), stubDeps({ env, files: text === undefined ? {} : { [path]: text } }));
const approvedAll = (base: string) => { const r = planApprovalEdit(base, CODEX_APPROVABLE_WRITE_TOOLS, "approve"); if (!r.ok) throw new Error(r.message); return r.next; };

describe("ISS-1489: codex-approvals", () => {
  it("H1: no config outside Codex skips", async () => {
    expect((await run(undefined)).status).toBe("skip");
  });

  it("H2: top-level never with writes unapproved advises, names the scope, the fix and the unchecked layers", async () => {
    const c = await run(`approval_policy = "never"\n${REG}`);
    expect(c.status).toBe("advise");
    expect(c.advice).toContain(`A Codex run using top level will refuse Storybloq writes: approval policy is never and ${N} write tools need approval`);
    expect(c.advice).toContain("storybloq setup --client codex --approve-writes");
    expect(c.advice).toContain(NOT_CHECKED);
  });

  it("H3: a profile with never advises naming that profile; a profile with another policy does not", async () => {
    const c = await run(`approval_policy = "on-request"\n[profiles.ci]\napproval_policy = "never"\n[profiles.dev]\napproval_policy = "on-request"\n${REG}`);
    expect(c.status).toBe("advise");
    expect(c.advice).toContain("A Codex run using profile ci will refuse");
    expect(c.advice).not.toContain("profile dev");
    expect(c.advice).not.toContain("top level");
  });

  it("H4: after --approve-writes it is ok; no never scope is ok", async () => {
    expect((await run(approvedAll(`approval_policy = "never"\n${REG}`))).status).toBe("ok");
    expect((await run(`approval_policy = "on-request"\n${REG}`)).status).toBe("ok");
  });

  it("H5/K4: a per-tool prompt beats a server default of approve, and is reported as an explicit setting, not a missing approval", async () => {
    const c = await run(`approval_policy = "never"\n[mcp_servers.storybloq]\ndefault_tools_approval_mode = "approve"\n[mcp_servers.storybloq.tools.${T}]\napproval_mode = "prompt"\n`);
    expect(c.status).toBe("advise");
    expect(c.advice).toContain("and 1 write tools need approval");
    expect(c.advice).toContain(`${T} (tool)`);
    expect(c.advice).not.toContain("prompt");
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
    const c = await run(`approval_policy = "never"\n${REG}`, "claude", { CODEX_HOME: "/elsewhere" }, "/elsewhere/config.toml");
    expect(c.status).toBe("advise");
    expect(c.detail.path).toBe("/elsewhere/config.toml");
  });

  it("A3: an unregistered or disabled storybloq server gets no approval advice", async () => {
    for (const text of [`approval_policy = "never"\n`, `approval_policy = "never"\n[mcp_servers.storybloq]\ncommand = "storybloq"\nenabled = false\n`]) {
      const c = await run(text);
      expect(c.status).toBe("skip");
      expect(c.message).not.toContain("--approve-writes");
      expect(c.advice).toBeNull();
    }
    expect((await run(`approval_policy = "never"\n`)).message).toContain("does not register the storybloq MCP server (approval policy never in top level)");
    expect((await run(`approval_policy = "never"\n[mcp_servers.storybloq]\nenabled = false\n`)).message).toContain("enabled = false");
  });

  it("A4: a config value is never echoed; an unrecognised value is unknown; profile names are sanitised", async () => {
    const odd = await run(`approval_policy = "never"\n${REG}[mcp_servers.storybloq.tools.${T}]\napproval_mode = """\nsk-SECRET-123\nline two"""\n`);
    const all = JSON.stringify(odd);
    expect(all).not.toContain("SECRET");
    expect(all).not.toContain("line two");
    expect(all).toContain(`${T} (tool)`);
    expect(odd.advice).toContain("does not recognise");
    // Only unrecognised values: unknown, never ok and never advice.
    const only = await run(`approval_policy = "never"\n[mcp_servers.storybloq]\ncommand = "storybloq"\ndefault_tools_approval_mode = "approve"\n[mcp_servers.storybloq.tools.${T}]\napproval_mode = 7\n`);
    expect(only.status).toBe("error");
    expect(only.detail.reason).toBe("unknown");
    const prof = await run(`${REG}[profiles."ci\\u001b[31mred"]\napproval_policy = "never"\n`);
    expect(prof.advice).not.toContain("\u001b");
    expect(prof.advice).toContain("profile ci?[31mred");
  });

  it("residuals: the commit-hook line appears only where writes are pre-approved under never; the push line only for a git-refs team board", async () => {
    const approved = approvedAll(`approval_policy = "never"\n${REG}`);
    const plain = await run(approved);
    expect(plain.status).toBe("ok");
    expect(plain.message).toContain("Pre-approved Storybloq writes in top level run this repository's git commit hooks when a write asks to commit (whether hooks exist is not checked).");
    expect(plain.message).not.toContain("pre-push");
    const team = await checkCodexApprovals(ctxFor(), stubDeps({ files: { [CFG]: approved, "/repo/.story/config.json": JSON.stringify({ team: { enabled: true, idAllocator: "git-refs" } }) } }));
    expect(team.message).toContain("Pre-approved creates in top level push an id ref to the configured remote, which runs its pre-push hook (this board uses git-refs ids).");
    const otherAlloc = await checkCodexApprovals(ctxFor(), stubDeps({ files: { [CFG]: approved, "/repo/.story/config.json": JSON.stringify({ team: { enabled: true, idAllocator: "local" } }) } }));
    expect(otherAlloc.message).not.toContain("pre-push");
    // Not pre-approved, or no never scope: no residual line.
    expect((await run(`approval_policy = "never"\n${REG}`)).advice).not.toContain("commit hooks");
    expect((await run(`approval_policy = "on-request"\n${REG}`)).message).not.toContain("commit hooks");
  });

  it("B1: a partially approved scope shows the missing-approvals advice AND the residual lines its approved tools can trigger", async () => {
    const one = `approval_policy = "never"\n${REG}[mcp_servers.storybloq.tools.storybloq_ticket_create]\napproval_mode = "approve"\n`;
    const c = await checkCodexApprovals(ctxFor(), stubDeps({ files: { [CFG]: one, "/repo/.story/config.json": JSON.stringify({ team: { enabled: true, idAllocator: "git-refs" } }) } }));
    expect(c.status).toBe("advise");
    expect(c.advice).toContain("have no approval; run `storybloq setup --client codex --approve-writes`");
    expect(c.advice).toContain("Pre-approved Storybloq writes in top level run this repository's git commit hooks");
    expect(c.advice).toContain("Pre-approved creates in top level push an id ref");
  });

  it("B1: every write tool excluded shows no residual and does not call writes pre-approved", async () => {
    const c = await run(`approval_policy = "never"\n[mcp_servers.storybloq]\ncommand = "storybloq"\nenabled_tools = []\n`);
    expect(c.status).toBe("ok");
    expect(c.message).toContain("no Storybloq write tool is enabled");
    expect(c.message).not.toContain("Pre-approved");
    expect(c.message).not.toContain("approved in each scope");
  });

  it("B1: an approved set with no commit-capable or creating tool shows no residual line", async () => {
    const only = `approval_policy = "never"\n[mcp_servers.storybloq]\ncommand = "storybloq"\nenabled_tools = ["storybloq_bus_send"]\n[mcp_servers.storybloq.tools.storybloq_bus_send]\napproval_mode = "approve"\n`;
    const c = await checkCodexApprovals(ctxFor(), stubDeps({ files: { [CFG]: only, "/repo/.story/config.json": JSON.stringify({ team: { enabled: true, idAllocator: "git-refs" } }) } }));
    expect(c.status).toBe("ok");
    expect(c.message).not.toContain("commit hooks");
    expect(c.message).not.toContain("id ref");
  });

  it("B1: on a git-refs board, an approved commit-capable tool that creates nothing gets the commit line but not the push line", async () => {
    const upd = `approval_policy = "never"\n[mcp_servers.storybloq]\ncommand = "storybloq"\nenabled_tools = ["storybloq_ticket_update"]\n[mcp_servers.storybloq.tools.storybloq_ticket_update]\napproval_mode = "approve"\n`;
    const c = await checkCodexApprovals(ctxFor(), stubDeps({ files: { [CFG]: upd, "/repo/.story/config.json": JSON.stringify({ team: { enabled: true, idAllocator: "git-refs" } }) } }));
    expect(c.message).toContain("run this repository's git commit hooks");
    expect(c.message).not.toContain("id ref");
  });

  describe("B2: every outcome with an available server carries the residual lines of its approved tools", () => {
    const TC = `[mcp_servers.storybloq.tools.storybloq_ticket_create]\napproval_mode = "approve"\n`;
    const tool = (name: string, value: string) => `[mcp_servers.storybloq.tools.${name}]\napproval_mode = ${value}\n`;
    const server = (enabled: string, extra = "") => `[mcp_servers.storybloq]\ncommand = "storybloq"\n${extra}enabled_tools = [${enabled}]\n`;
    const COMMIT = "Pre-approved Storybloq writes in top level run this repository's git commit hooks";
    const PUSH = "Pre-approved creates in top level push an id ref to the configured remote";
    const GIT_REFS = JSON.stringify({ team: { enabled: true, idAllocator: "git-refs" } });
    const cases: [string, string, string][] = [
      ["ok", "ok", server(`"storybloq_ticket_create"`) + TC],
      ["advise, missing", "advise", server(`"storybloq_ticket_create", "storybloq_ticket_update"`) + TC],
      ["advise, explicit", "advise", server(`"storybloq_ticket_create", "storybloq_ticket_update"`) + TC + tool("storybloq_ticket_update", `"prompt"`)],
      ["error, unknown only", "error", server(`"storybloq_ticket_create", "storybloq_ticket_update"`) + TC + tool("storybloq_ticket_update", "7")],
      ["mixed", "advise", server(`"storybloq_ticket_create", "storybloq_ticket_update", "storybloq_note_update", "storybloq_issue_update"`) + TC + tool("storybloq_ticket_update", `"prompt"`) + tool("storybloq_note_update", "7")],
    ];
    it.each(cases)("%s", async (_name, status, body) => {
      const c = await checkCodexApprovals(ctxFor(), stubDeps({ files: { [CFG]: `approval_policy = "never"\n${body}`, "/repo/.story/config.json": GIT_REFS } }));
      expect(c.status).toBe(status);
      expect(c.message).toContain(COMMIT);
      expect(c.message).toContain(PUSH);
    });
    it.each([
      // A storybloq tools table would itself define mcp_servers.storybloq, so absence has none.
      ["server absent", `approval_policy = "never"\n[mcp_servers.other]\ncommand = "x"\n${tool("storybloq_ticket_create", `"approve"`).replace("storybloq.tools", "other.tools")}`],
      ["server disabled", `approval_policy = "never"\n[mcp_servers.storybloq]\ncommand = "storybloq"\nenabled = false\n${TC}`],
    ])("skip, %s: neither line", async (_name, text) => {
      const c = await checkCodexApprovals(ctxFor(), stubDeps({ files: { [CFG]: text, "/repo/.story/config.json": GIT_REFS } }));
      expect(c.status).toBe("skip");
      expect(c.message).not.toContain("Pre-approved");
    });
  });
});
