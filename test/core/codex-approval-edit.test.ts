/** ISS-1489 (H4): the Codex approval editor parses, edits plain tables only, validates, and refuses. */
import { describe, expect, it } from "vitest";
import { parse } from "smol-toml";
import { planApprovalEdit } from "../../src/core/codex-approval-edit.js";

const A = "storybloq_status";
const B = "storybloq_ticket_get";
const ok = (r: ReturnType<typeof planApprovalEdit>) => { if (!r.ok) throw new Error(r.message); return r; };

describe("ISS-1489: approve", () => {
  it("appends missing tables, keeps comments and other servers, and a second run is byte-identical", () => {
    const raw = `# my config\nmodel = "x" # keep\n\n[mcp_servers.other.tools.${A}]\napproval_mode = "approve"\n`;
    const r = ok(planApprovalEdit(raw, [A, B], "approve"));
    expect(r.next.startsWith(raw)).toBe(true);
    expect(r.next).toContain(`[mcp_servers.storybloq.tools.${A}]\napproval_mode = "approve"\n`);
    const again = ok(planApprovalEdit(r.next, [A, B], "approve"));
    expect(again.changed).toBe(false);
    expect(again.next).toBe(r.next);
  });

  it("never overwrites an explicit approval_mode, and names each kept value (the main-branch overwrite defect)", () => {
    const raw = `[mcp_servers.storybloq.tools.${A}]\napproval_mode = "prompt" # mine\n`;
    const r = ok(planApprovalEdit(raw, [A], "approve"));
    expect(r.changed).toBe(false);
    expect(r.kept).toEqual([{ tool: A, value: "prompt" }]);
  });

  it("adds the key to an existing plain table that lacks it, keeping its other keys", () => {
    const raw = `[mcp_servers.storybloq.tools.${A}]\noutput_token_limit = 9 # note\n`;
    const r = ok(planApprovalEdit(raw, [A], "approve"));
    expect((parse(r.next) as any).mcp_servers.storybloq.tools[A]).toEqual({ approval_mode: "approve", output_token_limit: 9 });
    expect(r.next).toContain("output_token_limit = 9 # note");
  });

  it.each([
    ["a quoted header (the main-branch duplicate-table defect)", `[mcp_servers."storybloq".tools."${A}"]\napproval_mode = "prompt"\n`],
    ["a dotted key", `[mcp_servers.storybloq]\ntools.${A}.approval_mode = "prompt"\n`],
    ["an inline table", `[mcp_servers.storybloq.tools]\n${A} = { approval_mode = "prompt" }\n`],
    ["our header inside a multiline string", `note = """\n[mcp_servers.storybloq.tools.${A}]\n"""\n`],
    ["malformed TOML", `[mcp_servers.storybloq.tools.${A}\napproval_mode = \n`],
  ])("refuses %s with no write and a line", (_name, raw) => {
    const r = planApprovalEdit(raw, [A], "approve");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.line).not.toBeNull();
      expect(r.message).toMatch(/nothing was changed|refused/);
    }
  });
});

describe("ISS-1489: the candidate is validated before any write", () => {
  it("our header text inside a string, beside a quoted real table, is refused by validation, not edited into the string", () => {
    const raw = `note = """\n[mcp_servers.storybloq.tools.${A}]\n"""\n\n[mcp_servers."storybloq".tools."${A}"]\noutput_token_limit = 1\n`;
    const r = planApprovalEdit(raw, [A], "approve");
    expect(r.ok).toBe(false);
  });
});

describe("ISS-1489: revoke", () => {
  it("removes only an exact approve; a table with other keys keeps them; other values are kept", () => {
    const raw = `[mcp_servers.storybloq.tools.${A}]\napproval_mode = "approve"\n\n[mcp_servers.storybloq.tools.${B}]\napproval_mode = "approve"\noutput_token_limit = 5\n\n[mcp_servers.storybloq.tools.storybloq_note_get]\napproval_mode = "prompt"\n`;
    const r = ok(planApprovalEdit(raw, [A, B, "storybloq_note_get"], "revoke"));
    const doc = parse(r.next) as any;
    expect(doc.mcp_servers.storybloq.tools[A]).toBeUndefined();
    expect(doc.mcp_servers.storybloq.tools[B]).toEqual({ output_token_limit: 5 });
    expect(doc.mcp_servers.storybloq.tools.storybloq_note_get).toEqual({ approval_mode: "prompt" });
    expect(r.kept).toEqual([{ tool: "storybloq_note_get", value: "prompt" }]);
    expect(r.stillApprovedByDefault).toEqual([]);
  });

  it("K2: with a server default of approve, revocation reports the tools that stay approved", () => {
    const raw = `[mcp_servers.storybloq]\ndefault_tools_approval_mode = "approve"\n\n[mcp_servers.storybloq.tools.${A}]\napproval_mode = "approve"\n`;
    const r = ok(planApprovalEdit(raw, [A, B], "revoke"));
    expect(r.stillApprovedByDefault).toEqual([A, B]);
    expect((parse(r.next) as any).mcp_servers.storybloq.default_tools_approval_mode).toBe("approve");
  });
});

describe("ISS-1489 A2: revoke keeps the user's comments", () => {
  it("a commented header keeps its table and comment; an inline comment on the approval line becomes its own line", async () => {
    const raw = `[mcp_servers.storybloq.tools.${A}] # mine, keep\napproval_mode = "approve"\n\n[mcp_servers.storybloq.tools.${B}]\napproval_mode = "approve" # set for CI\noutput_token_limit = 5\n`;
    const r = ok(planApprovalEdit(raw, [A, B], "revoke"));
    expect(r.next).toContain(`[mcp_servers.storybloq.tools.${A}] # mine, keep\n`);
    expect(r.next).toContain(`[mcp_servers.storybloq.tools.${B}]\n# set for CI\noutput_token_limit = 5\n`);
    expect(r.next).not.toContain('approval_mode = "approve"');
  });

  it("an inline comment alone also keeps the table; a comment line inside the table keeps it", async () => {
    const raw = `[mcp_servers.storybloq.tools.${A}]\napproval_mode = "approve" # why\n\n[mcp_servers.storybloq.tools.${B}]\n# note\napproval_mode = "approve"\n`;
    const r = ok(planApprovalEdit(raw, [A, B], "revoke"));
    expect(r.next).toBe(`[mcp_servers.storybloq.tools.${A}]\n# why\n\n[mcp_servers.storybloq.tools.${B}]\n# note\n`);
  });
});
