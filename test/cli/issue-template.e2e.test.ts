/**
 * ISS-1431 (plan A, commit 4): `issue create --template` through real yargs
 * parsing (the built dist/cli.js), and the five-part shape in the
 * storybloq_issue_create description. Needs a current dist/cli.js.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { E2ECliFixture, runE2ECli } from "../helpers/e2e-cli.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { initProject } from "../../src/core/init.js";
import { ISSUE_TEMPLATE } from "../../src/cli/commands/issue-template.js";
import { handleReference } from "../../src/cli/commands/reference.js";

vi.setConfig({ testTimeout: 30_000 });

let fixture: E2ECliFixture;
beforeAll(async () => { fixture = await E2ECliFixture.create(); });
afterAll(async () => { await fixture.cleanup(); });

function dir(name: string): string {
  const d = join(fixture.root, name);
  mkdirSync(d, { recursive: true });
  return d;
}

function run(cwd: string, ...args: string[]) {
  const r = runE2ECli(fixture, args, { cwd });
  return { code: r.status ?? 1, out: r.stdout, err: r.stderr };
}

describe("ISS-1431 issue create --template", () => {
  it("prints the scaffold outside any project, exits 0 and writes nothing", () => {
    const cwd = dir("no-project");
    const r = run(cwd, "issue", "create", "--template");
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe(ISSUE_TEMPLATE);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("JSON wraps the scaffold in the success envelope", () => {
    const r = run(dir("no-project-json"), "issue", "create", "--template", "--format", "json");
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out)).toEqual({ version: 1, data: { template: ISSUE_TEMPLATE } });
  });

  it("--template with a create option is refused, naming it", () => {
    const r = run(dir("no-project-mixed"), "issue", "create", "--template", "--title", "x");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("The --template option takes no other create option: --title");
  });

  it("an ordinary create still requires title, severity, and impact or stdin, with today's messages", async () => {
    const cwd = dir("project");
    await initProject(cwd, { name: "tpl" });
    expect(run(cwd, "issue", "create", "--severity", "low", "--impact", "i").out).toContain("Missing required argument: title");
    expect(run(cwd, "issue", "create", "--title", "t", "--impact", "i").out).toContain("Missing required argument: severity");
    expect(run(cwd, "issue", "create", "--impact", "i").out).toContain("Missing required arguments: title, severity");
    expect(run(cwd, "issue", "create", "--title", "t", "--severity", "low").out).toContain("Specify either --impact or --stdin");
    // The missing-argument path is yargs's own: invalid_input with the usage appendix, as before.
    expect(run(cwd, "issue", "create", "--impact", "i").out).toMatch(/^Error \[invalid_input\]: Missing required arguments: title, severity[\s\S]*--title +Issue title +\[string\] \[required\]/);
    const ok = run(cwd, "issue", "create", "--title", "t", "--severity", "low", "--impact", "i", "--format", "json");
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.out).data.id).toBe("ISS-001");
  });
});

describe("ISS-1431 the reference shows a valid template call", () => {
  it("the generated entry has an ordinary form and a template form without title or severity", () => {
    const line = handleReference("md").split("\n").find((l) => l.startsWith("- **issue create**"))!;
    const [ordinary, template] = line.split(" | ");
    expect(ordinary).toContain("(--title, --severity,");
    expect(ordinary).not.toContain("--template");
    expect(template).toBe("**issue create** (--template, --format?) - Create a new issue");
  });
});

describe("ISS-1431 the issue_create description", () => {
  it("carries the five-part shape in one line", async () => {
    const root = dir("mcp");
    await initProject(root, { name: "tpl-mcp" });
    const server = new McpServer({ name: "t", version: "0" });
    registerAllTools(server, root);
    const client = new Client({ name: "t", version: "0" });
    const [c, s] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(s), client.connect(c)]);
    const tool = (await client.listTools()).tools.find((t) => t.name === "storybloq_issue_create")!;
    expect(tool.description).toBe("Create a new issue. Concurrent creates get distinct sequential IDs. Impact shape: finding first; file:line; the sha it was read at; verified against main; one fix sentence.");
  });
});
