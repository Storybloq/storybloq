/**
 * T-577 D: the scripted topology run on the reference federation, through the
 * real CLI in the isolated E2ECliFixture. Register the unregistered sibling,
 * read a root ruling from it (not_found before), unregister it, not_found
 * again; the status advisory follows the same arc. The nested variant runs the
 * same round trip. A structural row keeps real Care2Talk paths out of code.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { E2ECliFixture, parseE2EJson, runE2ECli } from "../../helpers/e2e-cli.js";
import { buildReferenceFederation, type ReferenceFederation } from "../../helpers/reference-federation.js";
import { stripComments } from "../../helpers/cli-spawn-scan.js";

let fixture: E2ECliFixture;
let fed: ReferenceFederation;
let rid: string;

type Envelope = { data?: Record<string, unknown>; error?: { code: string; message: string } };
const cli = (cwd: string, ...args: string[]) => runE2ECli(fixture, args, { cwd, timeout: 60_000 });
const json = (cwd: string, ...args: string[]) => parseE2EJson<Envelope>(cli(cwd, ...args, "--format", "json"));
const advisory = (cwd: string) => (json(cwd, "status").data as { federationAdvisory?: { kind: string; roots: string[] } }).federationAdvisory;

beforeAll(async () => {
  fixture = await E2ECliFixture.create();
  fed = await buildReferenceFederation();
  const created = json(fed.root, "ruling", "create", "--text", "Both apps use the shared design tokens.", "--context", "Which token source do the apps read?",
    "--attribution", "owner-direct", "--date", "2026-12-07", "--client-task-id", "t577d");
  rid = (created.data as { id: string }).id;
  expect(rid).toMatch(/^r-/);
}, 120_000);

afterAll(async () => {
  if (fed) rmSync(fed.base, { recursive: true, force: true });
  await fixture?.cleanup?.();
});

describe("reference federation: the sibling round trip", () => {
  it("the advisory shows on the unregistered sibling and not on the registered one", () => {
    expect(advisory(fed.mobile)).toMatchObject({ kind: "possible", roots: [fed.root] });
    expect(advisory(fed.web)).toBeUndefined();
  });

  it("register, read the root ruling, unregister, not_found again", () => {
    expect(json(fed.mobile, "ruling", "get", rid).error?.code).toBe("not_found");

    const reg = cli(fed.root, "node", "register", fed.mobile, "--format", "json");
    expect(reg.status, reg.stdout + reg.stderr).toBe(0);
    const got = json(fed.mobile, "ruling", "get", rid);
    expect(got.data).toMatchObject({ id: rid, servedFrom: fed.root });
    expect(advisory(fed.mobile)).toBeUndefined();

    const unreg = cli(fed.root, "node", "unregister", "mobile", "--format", "json");
    expect(unreg.status, unreg.stdout + unreg.stderr).toBe(0);
    expect(json(fed.mobile, "ruling", "get", rid).error?.code).toBe("not_found");
    expect(advisory(fed.mobile)).toMatchObject({ kind: "possible", roots: [fed.root] });
  }, 240_000);
});

describe("reference federation: the nested variant", () => {
  it("a separate repository inside the root's directory registers, reads the root ruling, and unregisters", () => {
    expect(json(fed.nested, "ruling", "get", rid).error?.code).toBe("not_found");
    const reg = cli(fed.root, "node", "register", fed.nested, "--format", "json");
    expect(reg.status, reg.stdout + reg.stderr).toBe(0);
    expect(json(fed.nested, "ruling", "get", rid).data).toMatchObject({ id: rid, servedFrom: fed.root });
    const unreg = cli(fed.root, "node", "unregister", "tools", "--format", "json");
    expect(unreg.status, unreg.stdout + unreg.stderr).toBe(0);
    expect(json(fed.nested, "ruling", "get", rid).error?.code).toBe("not_found");
  }, 240_000);
});

describe("no real owner-board name in code", () => {
  const PKG = fileURLToPath(new URL("../../..", import.meta.url));
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === "fixtures" || e.name === "node_modules" ? [] : files(join(dir, e.name))) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []);
  // Built from parts so this file does not match itself.
  const WORD = ["care", "2", "talk"].join("");
  const REAL = new RegExp(WORD, "i");

  it("src and test code (comments removed) never name the real board", () => {
    const hits = [...files(join(PKG, "src")), ...files(join(PKG, "test"))]
      .filter((f) => REAL.test(stripComments(readFileSync(f, "utf-8"))))
      .map((f) => relative(PKG, f));
    expect(hits).toEqual([]);
  });

  it("the detector sees a path in code and ignores one in a comment", () => {
    expect(REAL.test(stripComments(`const p = "/Users/x/Developer/${WORD}/app";`))).toBe(true);
    expect(REAL.test(stripComments(`// shaped like ${WORD}\nconst p = 1;`))).toBe(false);
  });
});
