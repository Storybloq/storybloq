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
import { counted } from "../helpers/socket-room.js";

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

  /**
   * For each file: how often it runs tsx's command line or gives a socket's path away, and how often it passes a
   * directory or a path through test/helpers/socket-room.ts. A place more, or a check less, changes a number: before
   * the number is changed here, the directory of the new place needs its entry in SOCKET_PATHS.
   */
  const PLACES: Readonly<Record<string, readonly [opens: number, checked: number]>> = {
    "test/autonomous/cancellation-intent.test.ts": [1, 1],
    "test/autonomous/lens-harness/coverage-review-lock.test.ts": [1, 1],
    "test/bus/codex-app-server.test.ts": [1, 1],
    "test/cli/session-guard-fallback.test.ts": [1, 1],
    "test/core/project-lock.test.ts": [1, 1],
    "test/skill/priming-cost.test.ts": [5, 1],
    "test/tooling/onboarding-eval-judge-runner.test.ts": [4, 1],
    "test/tooling/t538-2b-serve.test.ts": [1, 1],
    "test/tooling/t538-client-home.test.ts": [3, 1],
    "test/tooling/t538-fault-race.test.ts": [1, 1],
    "test/tooling/t538-no-host-bypass.test.ts": [2, 2],
    "test/tooling/t538-proxy.test.ts": [7, 3],
    "test/tooling/t538-s3-launcher.test.ts": [2, 1],
    "test/tooling/t538-s5a-variants.test.ts": [8, 5],
    "test/tooling/t538-signed-in-refusal.test.ts": [2, 2],
  };
  const TSX = /tsx\/dist\/cli|"tsx", "dist", "cli\.mjs"|"\.bin", "tsx"|\.bin\/tsx|"npx", \["tsx"/;
  const ON_A_PATH = /\.listen\((?!\d|port\b)|\bsockPath: /g;
  const times = (code: string, what: RegExp) => code.match(what)?.length ?? 0;
  const checked = (code: string) => times(code, /\b(?:tsxTmpdir|openedSocket)\(import\.meta\.url, /g);
  /** A constant that holds tsx's command line counts at every place that uses it. */
  const opens = (code: string) => code.split("\n").filter((l) => TSX.test(l)).reduce((n, line) => {
    const constant = /^\s*const (\w+) = /.exec(line)?.[1];
    return n + (constant === undefined ? 1 : times(code, new RegExp(`\\b${constant}\\b`, "g")) - 1);
  }, times(code, ON_A_PATH));

  it("every test file that runs tsx's command line, or listens on a path, has its entries, and as many places as were counted", () => {
    /** These listen, but on nothing that is below TMPDIR and long. */
    const NOT_BELOW_TMPDIR = [
      "test/cli/commands/handover-lines-goldens.test.ts", // a bare file name, from inside its directory
      "test/core/handover-selection.test.ts", // a bare file name, from inside its directory
      "test/tooling/release-gate-socket-budget.test.ts", // this file: at the limit on purpose
      "test/tooling/t538-container.docker.test.ts", // inside a container
    ];
    const found: Record<string, readonly [number, number]> = {};
    const walk = (dir: string): void => {
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, d.name);
        if (d.isDirectory()) walk(p);
        else if (d.name.endsWith(".test.ts") && !NOT_BELOW_TMPDIR.includes(relative(PKG, p))) {
          const code = readFileSync(p, "utf-8");
          if (opens(code) > 0) found[relative(PKG, p)] = [opens(code), checked(code)];
        }
      }
    };
    walk(join(PKG, "test"));
    expect(found).toEqual(PLACES);
    expect([...new Set(SOCKET_PATHS.map((e) => e.file))].sort()).toEqual(Object.keys(PLACES).sort());
  });

  it.each([
    ["a use more of the constant that holds tsx's command line", "test/skill/priming-cost.test.ts", "execFile(process.execPath, [TSX_CLI, SCRIPT_PATH], { env });", 1, 0],
    ["a second command line, written out in place", "test/tooling/t538-fault-race.test.ts", 'spawn(join(PKG, "node_modules", ".bin", "tsx"), [script]);', 1, 0],
    ["a socket more", "test/bus/codex-app-server.test.ts", 'other.listen(join(dir, "app-server-control.sock"));', 1, 0],
    ["a proxy more, with its path checked", "test/tooling/t538-proxy.test.ts", 'startProxy({ sockPath: openedSocket(import.meta.url, join(root, "s", "p.sock")) });', 1, 1],
  ])("the count sees %s, though every name in the file stays", (_name, file, line, more, checks) => {
    const code = `${text(file)}\n${line}\n`;
    expect([opens(code), checked(code)]).toEqual([PLACES[file]![0] + more, PLACES[file]![1] + checks]);
  });
});

describe("test/helpers/socket-room.ts lets a path through only as the table has it", () => {
  const start = { given: "/short/T", real: "/private/short/T" };
  const pass = (file: string, tsx: boolean, path: string) => counted(file, tsx, path, start);
  const filled = (e: SocketPath) => `${e.real ? start.real : start.given}${e.dir.replaceAll("XXXXXX", "aB3xY9")}`;

  it("every entry of the table", () => {
    for (const e of SOCKET_PATHS) expect(pass(e.file, e.tsx, filled(e))).toBe(filled(e));
  });

  const PC = "test/skill/priming-cost.test.ts";
  const CH = "test/tooling/t538-client-home.test.ts";
  const PROXY = "test/tooling/t538-proxy.test.ts";
  it.each([
    ["a directory more, between TMPDIR and the test's own", PC, true, "/short/T/run/pc-aB3xY9"],
    ["the same with the test's own name twice", PC, true, "/short/T/pc-aB3xY9/pc-aB3xY9"],
    ["a directory more, below the test's own", CH, true, "/private/short/T/ch-aB3xY9/deep/tmp"],
    ["a directory more, above a socket", PROXY, false, "/short/T/t538paB3xY9/s/s/proxy.sock"],
    ["the real spelling where the table has the given one", PC, true, "/private/short/T/pc-aB3xY9"],
    ["the given spelling where the table has the real one", CH, true, "/short/T/ch-aB3xY9/tmp"],
    ["a longer name", PC, true, "/short/T/pcx-aB3xY9"],
    ["TMPDIR itself, which another file may use", PC, true, "/short/T"],
    ["another file's directory", PC, true, "/short/T/n-aB3xY9"],
    ["a socket where the table has a tsx child", PC, false, "/short/T/pc-aB3xY9"],
    ["a path outside TMPDIR", PC, true, "/elsewhere/pc-aB3xY9"],
    ["a file the table does not have", "test/tooling/new.test.ts", true, "/short/T/pc-aB3xY9"],
  ])("not %s", (_name, file, tsx, path) => {
    expect(() => pass(file, tsx, path)).toThrow(`${file}: ${tsx ? "a tsx child's TMPDIR" : "a socket"} ${path} is not in the table of scripts/release-gate/socket-budget.mjs`);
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
