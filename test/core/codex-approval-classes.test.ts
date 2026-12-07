/** ISS-1489 (H1): every registered tool is in exactly one Codex approval class. */
import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { initProject } from "../../src/core/init.js";
import { CODEX_READ_ONLY_APPROVAL_TOOLS } from "../../src/cli/commands/setup-skill.js";
import { CODEX_APPROVABLE_WRITE_TOOLS, CODEX_NEVER_PREAPPROVED_TOOLS, CODEX_UNLISTED_READ_TOOLS, CODEX_WRITE_TOOL_TRAITS } from "../../src/core/codex-approval-classes.js";
import { HIDDEN_LEGACY_TOOLS, WRITE_FAMILIES } from "../../src/core/write-families.js";

export async function registeredToolNames(): Promise<string[]> {
  const root = await mkdtemp(join(tmpdir(), "codex-classes-"));
  try {
    await initProject(root, { name: "classes" });
    const server = new McpServer({ name: "t", version: "0" });
    registerAllTools(server, root);
    return Object.keys((server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools).sort();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("ISS-1489: Codex approval classes", () => {
  it("every registered tool is in exactly one class; hidden legacy names follow their family into class 2", async () => {
    const names = await registeredToolNames();
    expect(names.length).toBeGreaterThan(90);
    const classes: Record<string, readonly string[]> = {
      "1": CODEX_READ_ONLY_APPROVAL_TOOLS,
      R: CODEX_UNLISTED_READ_TOOLS,
      "2": CODEX_APPROVABLE_WRITE_TOOLS,
      "3": Object.keys(CODEX_NEVER_PREAPPROVED_TOOLS),
    };
    const unclassified: string[] = [];
    for (const name of names) {
      if (HIDDEN_LEGACY_TOOLS.has(name)) {
        const family = WRITE_FAMILIES.find((f) => name.startsWith(f.prefix))!;
        expect(CODEX_APPROVABLE_WRITE_TOOLS as readonly string[], name).toContain(family.name);
        continue;
      }
      const hits = Object.entries(classes).filter(([, list]) => list.includes(name)).map(([k]) => k);
      if (hits.length !== 1) unclassified.push(`${name}: ${hits.length === 0 ? "unclassified" : `in ${hits.join(",")}`}`);
    }
    expect(unclassified).toEqual([]);
    // Nothing classified that is not registered (a stale entry would hide a rename).
    for (const list of Object.values(classes)) for (const n of list) expect(names, n).toContain(n);
    expect([CODEX_READ_ONLY_APPROVAL_TOOLS.length, CODEX_UNLISTED_READ_TOOLS.length, CODEX_APPROVABLE_WRITE_TOOLS.length, Object.keys(CODEX_NEVER_PREAPPROVED_TOOLS).length]).toEqual([30, 19, 40, 10]);
  });

  it("every class 3 entry carries a reason", () => {
    for (const [name, reason] of Object.entries(CODEX_NEVER_PREAPPROVED_TOOLS)) expect(reason.trim().length, name).toBeGreaterThan(10);
  });

  it("B1: every class 2 tool states whether it accepts commit and whether it creates an id; commit matches the registered schema", async () => {
    expect(Object.keys(CODEX_WRITE_TOOL_TRAITS).sort()).toEqual([...CODEX_APPROVABLE_WRITE_TOOLS].sort());
    const root = await mkdtemp(join(tmpdir(), "codex-traits-"));
    try {
      await initProject(root, { name: "traits" });
      const server = new McpServer({ name: "t", version: "0" });
      registerAllTools(server, root);
      const registered = (server as unknown as { _registeredTools: Record<string, { inputSchema?: unknown }> })._registeredTools;
      for (const tool of CODEX_APPROVABLE_WRITE_TOOLS) {
        const schema = registered[tool]!.inputSchema as { shape?: Record<string, unknown> } | Record<string, unknown> | undefined;
        const shape = (schema && "shape" in schema && schema.shape ? schema.shape : schema ?? {}) as Record<string, unknown>;
        expect(CODEX_WRITE_TOOL_TRAITS[tool]!.commit, tool).toBe("commit" in shape);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
