/**
 * T-570 slice 3 (1b): the room a socket path leaves for the suite's TMPDIR
 * (scripts/release-gate/socket-budget.mjs). The limit is counted from a table
 * of every socket the package's tests open below TMPDIR, so the table is held
 * to the test files here, and the limit to complete socket paths.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { SOCKET_PATHS, SOCKET_PATH_LIMIT, socketSuffix, tmpdirLimit, type SocketPath } from "../../scripts/release-gate/socket-budget.mjs";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const text = (file: string) => readFileSync(join(PKG, file), "utf-8");
const bytes = (s: string) => Buffer.byteLength(s);

/** Every complete socket path for a TMPDIR of `room` bytes, each below the spelling its test uses. */
function socketPaths(room: number, uid: number, extra: number): string[] {
  const alias = `/${"a".repeat(room - 1)}`;
  const real = `/${"r".repeat(room - 1 + extra)}`;
  return SOCKET_PATHS.map((e) => (e.real ? real : alias) + socketSuffix(e, uid));
}

describe("the table of socket paths holds to the test files", () => {
  it.each(SOCKET_PATHS.filter((e) => e.dir !== "").map((e) => [`${basename(e.file)} ${e.dir}`, e] as const))("%s", (_name, e: SocketPath) => {
    const code = text(e.file);
    const [first, ...rest] = e.dir.slice(1).split("/");
    const made = `"${first!.replace(/X{6}$/, "")}"`;
    const line = code.split("\n").find((l) => l.includes(made)) ?? "";
    expect(line, `${made} is no longer what ${e.file} makes`).not.toBe("");
    for (const name of rest) expect(code, `${name} below ${made}`).toContain(`"${name.replace(/X{6}$/, "")}"`);
    // The real spelling is longer: a test that starts to resolve TMPDIR needs its entry to say so.
    expect(/realpathSync\(mkdtempSync\(/.test(e.real ? code : line)).toBe(e.real);
  });

  it("every test file that runs tsx's command line, or listens on a path, has its entry", () => {
    const TSX = /tsx\/dist\/cli|"tsx", "dist", "cli\.mjs"|"\.bin", "tsx"|\.bin\/tsx|"npx", \["tsx"/;
    const ON_A_PATH = /\.listen\((?!\d|port\b)/;
    /** These listen, but on nothing that is below TMPDIR and long. */
    const NOT_BELOW_TMPDIR = [
      "test/cli/commands/handover-lines-goldens.test.ts", // a bare file name, from inside its directory
      "test/core/handover-selection.test.ts", // a bare file name, from inside its directory
      "test/tooling/release-gate-socket-budget.test.ts", // this file: at the limit on purpose
      "test/tooling/t538-container.docker.test.ts", // inside a container
    ];
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, d.name);
        if (d.isDirectory()) walk(p);
        else if (d.name.endsWith(".test.ts") && (TSX.test(readFileSync(p, "utf-8")) || ON_A_PATH.test(readFileSync(p, "utf-8")))) found.push(relative(PKG, p));
      }
    };
    walk(join(PKG, "test"));
    expect(found.filter((f) => !NOT_BELOW_TMPDIR.includes(f)).sort()).toEqual([...new Set(SOCKET_PATHS.map((e) => e.file))].sort());
  });
});

describe("the limit on TMPDIR", () => {
  const spelled = (n: number, c = "a") => `/${c.repeat(n - 1)}`;

  it.each([
    ["this macOS layout: uid 501, the real spelling 8 bytes longer", 501, 8, 60],
    ["a directory account's ten-digit uid", 1896053708, 8, 53],
    ["a longer alias expansion", 501, 20, 48],
    ["both", 1896053708, 20, 41],
    ["one spelling only: the paths below the real spelling are no longer the longest", 501, 0, 62],
  ])("%s", (_name, uid, extra, limit) => {
    expect(tmpdirLimit({ uid, alias: spelled(48), real: spelled(48 + extra) })).toBe(limit);
    const longest = (room: number) => Math.max(...socketPaths(room, uid, extra).map(bytes));
    expect(longest(limit)).toBe(SOCKET_PATH_LIMIT);
    expect(longest(limit + 1)).toBe(SOCKET_PATH_LIMIT + 1);
  });

  it("cancellation-intent's children have room in both of their directories, with one spelling to the last byte", () => {
    // Built here and not from the table: a directory that the table lacks would be missing here too.
    const ordinary = (room: number) => bytes(join(spelled(room), "sbq-XXXXXX", "tsx-501", "9999999.pipe"));
    const nested = (room: number) => bytes(join(spelled(room), "s-XXXXXX", "sbq-XXXXXX", "tsx-501", "9999999.pipe"));
    expect([nested(62), nested(63)]).toEqual([103, 104]);
    for (const [extra, limit] of [[0, 62], [8, 60]] as const) {
      expect(tmpdirLimit({ uid: 501, alias: spelled(48), real: spelled(48 + extra) })).toBe(limit);
      expect(Math.max(ordinary(limit), nested(limit))).toBeLessThanOrEqual(SOCKET_PATH_LIMIT);
    }
  });

  it("counts bytes, not characters", () => {
    // Four two-byte letters: 4 characters and 8 bytes more than the alias.
    expect(tmpdirLimit({ uid: 501, alias: "/t", real: `/t${"\u00e9".repeat(4)}` })).toBe(tmpdirLimit({ uid: 501, alias: "/t", real: `/t${"e".repeat(8)}` }));
  });

  it("a tsx child's socket carries the user id and a process id of seven digits", () => {
    const e = SOCKET_PATHS.find((x) => x.dir === "/ch-XXXXXX/tmp")!;
    expect(socketSuffix(e, 501)).toMatch(/^\/ch-XXXXXX\/tmp\/tsx-501\/\d{7}\.pipe$/);
    expect(socketSuffix(e, 501, "42")).toBe("/ch-XXXXXX/tmp/tsx-501/42.pipe");
  });
});
