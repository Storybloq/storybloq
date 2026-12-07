/**
 * T-577 D: the reference federation, built in a temp directory and never under
 * the real home. A Care2Talk-SHAPED topology only; no real board is read.
 *
 *   <base>/root      orchestrator, federation.allowNodeWrites true, one ruling
 *   <base>/web       sibling repository, registered and linked (via registerNode)
 *   <base>/mobile    sibling repository, NOT registered (the primary layout)
 *   <base>/root/tools  nested variant: a separate repository inside the root's directory, not registered
 *
 * Each board is its own git repository with one commit, set up through the
 * git fixture so no git config outside the temp tree is read or written.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { git as fixtureGit } from "./git-fixture.js";
import { initProject } from "../../src/core/init.js";
import { registerNode } from "../../src/core/node-register.js";

export interface ReferenceFederation {
  readonly base: string;
  readonly root: string;
  readonly web: string;
  readonly mobile: string;
  readonly nested: string;
}

function git(cwd: string, ...args: string[]): string {
  return fixtureGit(cwd, ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]);
}

async function repo(dir: string, name: string, type: "orchestrator" | "npm", extra: Record<string, unknown> = {}): Promise<string> {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q");
  await initProject(dir, { name, type });
  if (Object.keys(extra).length > 0) {
    const p = join(dir, ".story", "config.json");
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf-8")), ...extra }, null, 2) + "\n");
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return realpathSync(dir);
}

/** Builds the topology; the caller removes `base` when done. */
export async function buildReferenceFederation(): Promise<ReferenceFederation> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "t577-fed-")));
  const root = await repo(join(base, "root"), "root", "orchestrator", { federation: { allowNodeWrites: true } });
  const web = await repo(join(base, "web"), "web", "npm");
  const mobile = await repo(join(base, "mobile"), "mobile", "npm");
  const nested = await repo(join(root, "tools"), "tools", "npm");
  const r = await registerNode(root, web);
  if (!("steps" in r) || !r.ok) throw new Error("reference federation: registering web failed");
  return { base, root, web, mobile, nested };
}
