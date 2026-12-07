/**
 * ISS-1489 E1: default `setup --client codex` approval output is byte-identical
 * to the build of 88496d1c (before the editor) for an empty config and an
 * ordinary existing one. The expected files were produced by running that
 * commit's ensureCodexToolApprovals on the same inputs.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureCodexToolApprovals } from "../../src/cli/commands/setup-skill.js";

const FIX = join(__dirname, "../fixtures/codex-approvals-e1");
let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "codex-e1-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

describe("ISS-1489 E1: default approvals keep main's bytes", () => {
  it("an empty config", async () => {
    const cfg = join(dir, "config.toml");
    expect(await ensureCodexToolApprovals(cfg)).toBe("updated");
    expect(await readFile(cfg, "utf-8")).toBe(await readFile(join(FIX, "empty.base-88496d1c.toml"), "utf-8"));
  });

  it("an ordinary existing config (comments, env table, one approval already present, a profile)", async () => {
    const cfg = join(dir, "config.toml");
    await copyFile(join(FIX, "ordinary.in.toml"), cfg);
    expect(await ensureCodexToolApprovals(cfg)).toBe("updated");
    expect(await readFile(cfg, "utf-8")).toBe(await readFile(join(FIX, "ordinary.base-88496d1c.toml"), "utf-8"));
  });
});
