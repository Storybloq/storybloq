/** ISS-1489: an MCP gate-ack planFile is confined to the project; the CLI is not. */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confinePlanFile } from "../../src/cli/commands/gate-ack.js";

let base: string;
let root: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "planfile-")));
  root = join(base, "repo");
  await mkdir(join(root, "plans"), { recursive: true });
  await writeFile(join(root, "plans", "p.md"), "plan");
  await writeFile(join(base, "outside.md"), "secret");
  await symlink(base, join(root, "escape"));
});
afterEach(async () => { await rm(base, { recursive: true, force: true }); });

describe("ISS-1489: confinePlanFile", () => {
  it("accepts a project-relative or absolute path inside the project, resolved against the root", () => {
    expect(confinePlanFile("plans/p.md", root)).toBe(join(root, "plans", "p.md"));
    expect(confinePlanFile(join(root, "plans", "p.md"), root)).toBe(join(root, "plans", "p.md"));
  });

  it.each([
    ["a relative climb", "../outside.md"],
    ["an absolute path elsewhere", "/etc/hosts"],
    ["a symlinked directory leaving the project", "escape/outside.md"],
    ["a missing directory", "nope/p.md"],
  ])("refuses %s", (_name, p) => {
    expect(() => confinePlanFile(p, root)).toThrow(/planFile must/);
  });
});
