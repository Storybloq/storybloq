/** T-571 P2: a caller that is not the arrangement pen learns which identity check failed. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import yargs from "yargs";
import { initProject } from "../../src/core/init.js";
import { registerAllTools } from "../../src/mcp/tools.js";
import { registerArrangementCommand } from "../../src/cli/register.js";
import {
  compactArrangementCheckpoint,
  coordinateDuet,
  penIdentityRefusalMessage,
  rotateArrangement,
} from "../../src/core/duet-coordination.js";

const PEN = "pen-0123456789abcdef";
const id = "a-0123456789abcdef";
const dirs: string[] = [];
const originalCwd = process.cwd();
afterEach(async () => {
  process.chdir(originalCwd);
  process.exitCode = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function fixture(penId = PEN) {
  const root = await mkdtemp(join(tmpdir(), "duet-identity-"));
  dirs.push(root);
  await initProject(root, { name: "duet-identity" });
  await mkdir(join(root, ".story/arrangements"), { recursive: true });
  const arrangement = {
    id, lifecycle: "active", bounds: ["T-001"], gates: [],
    parties: [{ role: "pen", client: "codex", identityAnchor: penId }, { role: "worker", client: "codex", identityAnchor: "worker-0123456789" }],
    unreachability: { onIrreversibleWork: "hold" }, createdDate: "2026-09-07", updatedAt: "2026-09-07T00:00:00.000Z",
  };
  await writeFile(join(root, `.story/arrangements/${id}.json`), JSON.stringify(arrangement));
  vi.stubEnv("STORYBLOQ_CLIENT", "codex");
  vi.stubEnv("CODEX_THREAD_ID", "");
  vi.stubEnv("CLAUDE_CODE_SESSION_ID", "");
  return root;
}
const start = (clientTaskId: string | undefined) => ({
  id, action: "start" as const, expectedSessionId: null, expectedRevision: 0, newSessionId: randomUUID(), mode: "manager-collected" as const, clientTaskId,
});
const arrangementBytes = (root: string) => readFile(join(root, `.story/arrangements/${id}.json`), "utf8");
const msg = (actor: string | null, pen = PEN, client: "codex" | "claude" = "codex") =>
  penIdentityRefusalMessage(actor === null ? null : { client, id: actor }, { client: "codex", id: pen }, "record");

describe("T-571 P2: identity-mismatch wording", () => {
  it("I2: a typo at character 13 names it, shows 8-character prefixes, never the full ids, and keeps the authority sentence verbatim", () => {
    const typo = `${PEN.slice(0, 12)}X${PEN.slice(13)}`;
    const m = msg(typo);
    expect(m).toContain("Identity mismatch");
    expect(m).toContain("codex:pen-0123...");
    expect(m).toContain("the ids first differ at character 13 (lengths 20 and 20)");
    expect(m).not.toContain(PEN);
    expect(m).not.toContain(typo);
    expect(m.endsWith("Only the arrangement pen may record coordination state")).toBe(true);
  });

  it("I3: a typo inside the first 8 characters shows visibly different prefixes and the position", () => {
    const m = msg(`pex${PEN.slice(3)}`);
    expect(m).toContain("codex:pen-0123... and the caller is codex:pex-0123...");
    expect(m).toContain("first differ at character 3");
  });

  it("I4: another client is named as such, not as an id difference", () => {
    const m = msg(PEN, PEN, "claude");
    expect(m).toContain("this arrangement's pen is a codex task and the caller is a claude task");
    expect(m).not.toContain("differ at character");
  });

  it("I5: no resolved identity is not a mismatch", () => {
    const m = msg(null);
    expect(m).toMatch(/^Record needs a resolved client task id/);
    expect(m).not.toContain("mismatch");
    expect(m).toContain("Only the arrangement pen may record coordination state");
  });

  it("T2: ids under 12 characters are shown by length only; 12 and over by an 8-character prefix", () => {
    for (const len of [1, 8, 11]) {
      const short = "abcdefghijkl".slice(0, len);
      const m = msg(short, PEN);
      expect(m).toContain(`codex:(short id, ${len} characters)`);
      expect(m).not.toContain(`codex:${short}`);
    }
    const twelve = "abcdefghijkl";
    expect(msg(twelve, PEN)).toContain("codex:abcdefgh...");
    expect(msg(twelve, PEN)).not.toContain(twelve);
  });

  it("T3: unequal lengths report the earlier mismatch when there is one, and both lengths", () => {
    expect(msg("pen-0X23456789abcdefEXTRA")).toContain("the ids first differ at character 6 (lengths 20 and 25)");
  });

  it("T3: when one id is a prefix of the other, say where it ends, in both directions", () => {
    expect(msg(`${PEN}xyz`)).toContain("one id ends at character 20 and the other continues (lengths 20 and 23)");
    expect(msg(PEN.slice(0, 15))).toContain("one id ends at character 15 and the other continues (lengths 20 and 15)");
  });

  it("I6/I7: record, compact and rotate refuse through their real entry points with their own verb, writing nothing", async () => {
    const root = await fixture();
    const before = await arrangementBytes(root);
    const typo = `${PEN.slice(0, 12)}X${PEN.slice(13)}`;
    await expect(coordinateDuet(root, start(typo))).rejects.toThrow(/Identity mismatch.*Only the arrangement pen may record coordination state$/);
    await expect(compactArrangementCheckpoint(root, id, typo)).rejects.toThrow(/Identity mismatch.*Only the arrangement pen may compact coordination state$/);
    await expect(rotateArrangement(root, id, typo)).rejects.toThrow(/Identity mismatch.*Only the arrangement pen may rotate coordination state$/);
    expect(await arrangementBytes(root)).toBe(before);
    await expect(coordinateDuet(root, start(PEN))).resolves.toBeDefined();
  });

  it("T3: a malformed id resolves to no identity and gets the no-identity wording", async () => {
    const root = await fixture();
    await expect(coordinateDuet(root, start("bad id with spaces"))).rejects.toThrow(/^Record needs a resolved client task id/);
  });

  it("T1: the MCP refusal keeps its error envelope and carries the diagnostic", async () => {
    const root = await fixture();
    const tools = new Map<string, { handler: (args: unknown) => Promise<{ isError?: boolean; content: { text: string }[] }> }>();
    registerAllTools({ registerTool(name: string, _c: unknown, handler: never) { tools.set(name, { handler }); } } as never, root);
    const reply = await tools.get("storybloq_arrangement_coordinate")!.handler({ operation: start(`${PEN}z`) });
    expect(reply.isError).toBe(true);
    const text = reply.content[0]!.text;
    expect(text).toContain("Identity mismatch");
    expect(text).toContain("Only the arrangement pen may record coordination state");
  });

  it("T1: the CLI refusal keeps its exit status and carries the diagnostic", async () => {
    const root = await fixture();
    process.chdir(root);
    const output: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((s: string) => { output.push(String(s)); return true; }) as never);
    vi.spyOn(process.stderr, "write").mockImplementation(((s: string) => { output.push(String(s)); return true; }) as never);
    const { id: _i, clientTaskId: _c, ...operation } = start(undefined);
    await registerArrangementCommand(yargs().exitProcess(false)).parseAsync(["arrangement", "coordinate", id, "--json", JSON.stringify(operation), "--client-task-id", `${PEN}z`, "--format", "json"]);
    expect(process.exitCode).not.toBe(0);
    const out = output.join("");
    expect(out).toContain("invalid_input");
    expect(out).toContain("Identity mismatch");
    expect(out).toContain("Only the arrangement pen may record coordination state");
  });
});
