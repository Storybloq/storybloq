/**
 * ISS-1524: src/mcp/index.ts is a program. Whoever loads it starts a server in its own process: five test files did,
 * for a function that it exported, so running or only listing them started five servers on the checkout's own board.
 */
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { initProject } from "../../src/core/init.js";
import { runInGroup, type GroupRun, type GroupRunOptions } from "../../src/core/process-group.js";
import { E2ECliFixture } from "../helpers/e2e-cli.js";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const DEGRADED = ["test/mcp/session-intel-tool.test.ts", "test/mcp/health-tool.test.ts", "test/mcp/land-tool.test.ts", "test/mcp/session-guard-tool.test.ts", "test/cli/commands/t538-s2-setup-apply-cli.test.ts"];

const parse = (file: string, text = readFileSync(join(PKG, file), "utf-8")): ts.SourceFile => ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
const isImport = (n: ts.Node): boolean => ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword);

/**
 * Every literal in the file that is the entry's path from there, with or without an extension or as its directory,
 * whatever takes it: an import of any form, vi.mock, vi.importActual, require. Not seen: a path put together at run
 * time, and "." outside an import.
 */
function loads(file: string, text?: string): string[] {
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) && (node.text.includes("/") || isImport(node.parent))) {
      const target = resolve("/", dirname(file), node.text.replace(/\?.*$/s, "").replace(/\.[cm]?[jt]s$/, ""));
      if (/^\/src\/mcp(\/index)?$/.test(target)) found.push(`${file}: ${node.parent.getText().split("\n")[0]}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file, text));
  return found;
}

describe("ISS-1524: loading src/mcp/index.ts starts a server", () => {
  it("only the CLI and the evaluation bundle load it, each with a dynamic import", () => {
    const files = ["src", "scripts", "test"].flatMap((top) => (readdirSync(join(PKG, top), { recursive: true }) as string[]).filter((f) => /\.[cm]?[jt]sx?$/.test(f)).map((f) => `${top}/${f}`));
    expect(files.flatMap((file) => loads(file)).sort()).toEqual([
      'scripts/eval-fault-mcp.ts: import("../src/mcp/index.js")',
      'src/cli/index.ts: import("../mcp/index.js")',
    ]);
  }, 60_000);

  it.each([
    'import { a } from "../../src/mcp/index.js";', 'import "../../src/mcp/index";', 'export * from "../../src/mcp/index.ts";', 'import type { A } from "../../src/mcp";', "await import(`../../src/mcp/index.js?again`);",
    'vi.importActual("../../src/mcp/index.js");',
  ])("the scan finds %s", (text) => expect(loads("test/mcp/made-up.test.ts", text)).toHaveLength(1));

  it("the scan finds its directory from beside it, and nothing in other paths", () => {
    expect(loads("src/mcp/made-up.ts", 'import "."; import "./index.js"; const here = ".", root = "/", key = "src/mcp/index.ts#main"; import "./tools.js"; import "../index.js";')).toEqual(['src/mcp/made-up.ts: import ".";', 'src/mcp/made-up.ts: import "./index.js";']);
  });

  it("it exports nothing, so nobody has a reason to import it", () => {
    const exported = parse("src/mcp/index.ts").statements.filter((s) => ts.isExportDeclaration(s) || ts.isExportAssignment(s) || (ts.canHaveModifiers(s) && ts.getModifiers(s)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)));
    expect(exported.map((s) => s.getText().split("\n")[0])).toEqual([]);
  });

  it("listing the five files starts none", async () => {
    const e2e = await E2ECliFixture.create();
    let gone = true;
    try {
      const [board, tmp] = [join(e2e.root, "board"), join(e2e.root, "tmp")];
      for (const dir of [board, tmp]) mkdirSync(dir);
      await initProject(board, { name: "iss1524" });
      const entries = (): string[] => (readdirSync(join(board, ".story"), { recursive: true }) as string[]).sort();
      const before = entries();
      // A server that did start could not reach the checkout's board: it looks for one from its working directory upward, which is this scratch board; the two variables that name another are not in this environment, and test/setup.ts removes them.
      // It could also keep the listing from ending, and a worker can outlive the listing. So the listing has a POSIX process group of its own: at the deadline, or when the listing ends, all that is left of the group is stopped and waited for. Windows has no such group: there only the listing itself is stopped, at the deadline, and what outlives it is neither stopped nor looked for.
      let [stdout, stderr] = ["", ""];
      const options: GroupRunOptions = {
        command: process.execPath, args: [join(PKG, "node_modules", "vitest", "vitest.mjs"), "list", "--root", PKG, "--maxWorkers=4", ...DEGRADED],
        cwd: board, env: e2e.minimalEnv({ PATH: process.env.PATH!, TMPDIR: tmp }), timeoutMs: 45_000,
        onStdout: (c) => { stdout += c; }, onStderr: (c) => { stderr += c; },
      };
      gone = false;
      let run: GroupRun;
      try { run = await runInGroup(options); } catch (cause) { throw new Error(`a process of the listing could still be in ${e2e.root}`, { cause }); }
      gone = run.cleanup === "confirmed";
      const { exitCode, timedOut, cleanupDetail } = run;
      expect({ exitCode, timedOut, cleanupDetail }, `in ${e2e.root}: ${stderr}`).toEqual({ exitCode: 0, timedOut: false, cleanupDetail: null });
      expect(DEGRADED.filter((file) => !stdout.includes(`${file} > `))).toEqual([]);
      expect(`${stdout}${stderr}`).not.toContain("MCP server running");
      expect(entries()).toEqual(before);
    } finally {
      // The fixture stays when what the call started was not seen gone.
      if (gone) await e2e.cleanup();
    }
  }, 60_000);
});
