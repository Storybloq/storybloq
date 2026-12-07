import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDS, MCP_TOOLS, handleReference } from "../../../src/cli/commands/reference.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = join(__dirname, "..", "..", "..");

describe("reference command", () => {
  it("handleReference md format produces output", () => {
    const output = handleReference("md");
    expect(output).toContain("# storybloq Reference");
    expect(output).toContain("## CLI Commands");
    expect(output).toContain("## MCP Tools");
    expect(output).toContain("## Common Workflows");
    expect(output).toContain("## Troubleshooting");
    expect(output).toContain("## /story triage");
  });

  it("handleReference json format produces valid JSON", () => {
    const output = handleReference("json");
    const parsed = JSON.parse(output);
    expect(parsed.version).toBe(1);
    expect(parsed.data.commands).toHaveLength(COMMANDS.length);
    expect(parsed.data.mcpTools).toHaveLength(MCP_TOOLS.length);
  });

  it("COMMANDS registry covers all expected commands", () => {
    const names = COMMANDS.map((c) => c.name);
    // Core commands
    expect(names).toContain("init");
    expect(names).toContain("status");
    expect(names).toContain("validate");
    expect(names).toContain("snapshot");
    expect(names).toContain("recap");
    expect(names).toContain("export");
    expect(names).toContain("reference");
    expect(names).toContain("setup-skill");
    expect(names).toContain("health");
    // Ticket subcommands
    expect(names).toContain("ticket list");
    expect(names).toContain("ticket get");
    expect(names).toContain("ticket next");
    expect(names).toContain("ticket create");
    expect(names).toContain("ticket update");
    expect(names).toContain("ticket delete");
    // Issue subcommands
    expect(names).toContain("issue list");
    expect(names).toContain("issue get");
    expect(names).toContain("issue create");
    expect(names).toContain("issue update");
    expect(names).toContain("issue delete");
    // Phase subcommands
    expect(names).toContain("phase list");
    expect(names).toContain("phase current");
    expect(names).toContain("phase tickets");
    expect(names).toContain("phase create");
    expect(names).toContain("phase rename");
    expect(names).toContain("phase move");
    expect(names).toContain("phase delete");
    // Handover subcommands
    expect(names).toContain("handover list");
    expect(names).toContain("handover latest");
    expect(names).toContain("handover get");
    expect(names).toContain("handover create");
    // Blocker subcommands
    expect(names).toContain("blocker list");
    expect(names).toContain("blocker add");
    expect(names).toContain("blocker clear");
    expect(names).toContain("bus init");
    expect(names).toContain("bus send");
    expect(names).toContain("bus check");
  });

  it("MCP_TOOLS registry covers all expected tools", () => {
    const names = MCP_TOOLS.map((t) => t.name);
    expect(names).toContain("storybloq_status");
    expect(names).toContain("storybloq_health");
    expect(names).toContain("storybloq_phase_list");
    expect(names).toContain("storybloq_phase_current");
    expect(names).toContain("storybloq_phase_tickets");
    expect(names).toContain("storybloq_ticket_list");
    expect(names).toContain("storybloq_ticket_get");
    expect(names).toContain("storybloq_ticket_next");
    expect(names).toContain("storybloq_ticket_blocked");
    expect(names).toContain("storybloq_issue_list");
    expect(names).toContain("storybloq_issue_get");
    expect(names).toContain("storybloq_handover_list");
    expect(names).toContain("storybloq_handover_latest");
    expect(names).toContain("storybloq_handover_get");
    expect(names).toContain("storybloq_handover_create");
    expect(names).toContain("storybloq_blocker_list");
    expect(names).toContain("storybloq_validate");
    expect(names).toContain("storybloq_recap");
    expect(names).toContain("storybloq_snapshot");
    expect(names).toContain("storybloq_export");
    expect(names).toContain("storybloq_lesson_list");
    expect(names).toContain("storybloq_lesson_get");
    expect(names).toContain("storybloq_lesson_digest");
    expect(names).toContain("storybloq_lesson_create");
    expect(names).toContain("storybloq_lesson_update");
    expect(names).toContain("storybloq_lesson_reinforce");
    expect(names).toContain("storybloq_bus_send");
    expect(names).toContain("storybloq_bus_poll");
    expect(names).toContain("storybloq_bus_ack");
    expect(names).toContain("storybloq_bus_thread_get");
    expect(names).toContain("storybloq_bus_thread_update");
  });

  it("the JSON envelope paragraph names invalid_record and what it means (ISS-1430)", () => {
    const line = handleReference("md").split("\n").find((l) => l.startsWith("`--format json` returns"));
    expect(line).toContain("`invalid_record`: a file that failed to load.");
  });

  it("reference.md matches handleReference output (drift detection)", () => {
    const refPath = join(PROJECT_ROOT, "src", "skill", "reference.md");
    const onDisk = readFileSync(refPath, "utf-8");
    const generated = handleReference("md") + "\n";
    expect(onDisk).toBe(generated);
  });

  it("documents both merge-driver forms: a merge with its four positionals, and the capabilities probe (T-537)", async () => {
    const entry = COMMANDS.find((c) => c.name === "merge-driver")!;
    const merge = "storybloq merge-driver <ancestor> <ours> <theirs> <pathname> [--protocol <number>]";
    const probe = "storybloq merge-driver --capabilities [--protocol <number>]";
    expect(entry.usage).toContain(merge);
    expect(entry.usage).toContain(probe);
    expect(entry.flags).toEqual(["--protocol", "--capabilities"]);
    const line = handleReference("md").split("\n").find((l) => l.startsWith("- **merge-driver"));
    expect(line).toBe(
      "- **merge-driver <ancestor> <ours> <theirs> <pathname>** (--protocol?) | **merge-driver** (--protocol?, --capabilities) - " + entry.description,
    );
  });

  it("every command has a usage string", () => {
    for (const cmd of COMMANDS) {
      expect(cmd.usage).toBeTruthy();
      expect(cmd.usage).toContain("storybloq");
    }
  });

  it("option D: full-mode MCP lines print no parameter list, the legend says where parameters live, the degraded section keeps its lists", () => {
    const md = handleReference("md");
    const full = md.split("## MCP Tools")[1]!.split("### MCP Tools (degraded mode)")[0]!;
    const lines = full.split("\n").filter((l) => l.startsWith("- **storybloq_"));
    expect(lines.length).toBe(MCP_TOOLS.length);
    for (const l of lines) expect(l, l.slice(0, 60)).toMatch(/^- \*\*storybloq_[a-z_]+\*\* - /);
    expect(full).toContain("Argument names: `storybloq reference --format json` (? means optional). Types and constraints: the client's tool schema.");
    const degraded = md.split("### MCP Tools (degraded mode)")[1]!.split("## Review verdict artifacts")[0]!;
    expect(degraded).toMatch(/- \*\*storybloq_[a-z_]+\*\* \([^)]+\)/);
  });

  it("option D: the JSON reference carries every parameter of all registry tools, exactly as the checked data", () => {
    const json = JSON.parse(handleReference("json")).data as { mcpTools: { name: string; params?: string[] }[] };
    expect(json.mcpTools.length).toBe(MCP_TOOLS.length);
    expect(MCP_TOOLS.length).toBe(99);
    const byName = new Map(json.mcpTools.map((t) => [t.name, t.params ?? []]));
    for (const tool of MCP_TOOLS) expect(byName.get(tool.name), tool.name).toEqual([...(tool.params ?? [])]);
    expect(json.mcpTools.reduce((n, t) => n + (t.params?.length ?? 0), 0)).toBe(MCP_TOOLS.reduce((n, t) => n + (t.params?.length ?? 0), 0));
  });

  it("every MCP tool has a description", () => {
    for (const tool of MCP_TOOLS) {
      expect(tool.description).toBeTruthy();
      expect(tool.name).toMatch(/^storybloq_/);
    }
  });
});
