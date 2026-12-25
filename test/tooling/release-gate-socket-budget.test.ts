/**
 * T-570 slice 3 (1b): the room a socket path leaves for the suite's TMPDIR
 * (scripts/release-gate/socket-budget.mjs). The limit is counted from a table
 * of every socket the package's tests open below TMPDIR, so the table is held
 * to the test files here, and the limit to complete socket paths.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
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

/** The ways a value goes on to the call it is given to, or to the name that then holds it. */
const PASSES = new Set([
  ts.SyntaxKind.ArrayLiteralExpression, ts.SyntaxKind.ObjectLiteralExpression, ts.SyntaxKind.PropertyAssignment, ts.SyntaxKind.ShorthandPropertyAssignment,
  ts.SyntaxKind.SpreadElement, ts.SyntaxKind.SpreadAssignment, ts.SyntaxKind.PropertyAccessExpression, ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.ConditionalExpression, ts.SyntaxKind.BinaryExpression, ts.SyntaxKind.TemplateExpression, ts.SyntaxKind.TemplateSpan,
]);
const TSX = /(?:^|[\s/])(?:tsx\/(?:dist\/)?cli(?:\.[cm]js)?|\.bin\/tsx|npx (?:-\S+ )*tsx)(?![\w./-])/;
const LISTENS = /\.listen\((?!\d|port\b)|\bsockPath: /g;

/**
 * The places of one file that open a socket below TMPDIR: each call that is given tsx's command line, directly or by a
 * name that holds it, and each path that is listened on or given to the proxy. `unchecked` has those that do not pass
 * through test/helpers/socket-room.ts themselves, in the call: a check elsewhere says nothing about this one. So does
 * a command line that this scan cannot follow to a call.
 */
function socketPlaces(file: string, code: string): { opens: number; unchecked: string[] } {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const options: ts.CompilerOptions = { allowJs: true, noLib: true, noResolve: true };
  const checker = ts.createProgram([file], options, { ...ts.createCompilerHost(options), getSourceFile: (name) => (name === file ? source : undefined) }).getTypeChecker();
  const nodes: ts.Node[] = [];
  const collect = (n: ts.Node): void => { nodes.push(n); ts.forEachChild(n, collect); };
  collect(source);

  let opens = 0;
  const unchecked: string[] = [];
  const place = (n: ts.Node, checked: boolean): void => {
    opens += 1;
    if (!checked) unchecked.push(`${file}:${source.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
  };
  const isCheck = (n: ts.Node, by: string): boolean => ts.isCallExpression(n) && n.expression.getText() === by && n.arguments[0]?.getText() === "import.meta.url";
  /** The value that `name` has in the end: undefined when a later member could replace it. */
  const last = (o: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
    const m = [...o.properties].reverse().find((p) => ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name!) || p.name!.getText().replace(/["']/g, "") === name);
    return m !== undefined && ts.isPropertyAssignment(m) ? m.initializer : undefined;
  };

  /** The start's one `env` ends in a checked TMPDIR; sealedNpm is given the function that makes that directory. */
  const startChecked = (start: ts.CallExpression | ts.NewExpression): boolean => {
    const given = [...(start.arguments ?? [])];
    if (start.expression.getText() === "sealedNpm") return given.some((a) => ts.isArrowFunction(a) && isCheck(a.body, "tsxTmpdir"));
    const holders: ts.ObjectLiteralExpression[] = [];
    const look = (n: ts.Node): void => {
      if (ts.isObjectLiteralExpression(n) && n.properties.some((p) => p.name?.getText() === "env")) holders.push(n);
      if (PASSES.has(n.kind)) ts.forEachChild(n, look);
    };
    given.forEach(look);
    const env = holders.length === 1 ? last(holders[0]!, "env") : undefined;
    const tmp = env !== undefined && ts.isObjectLiteralExpression(env) ? last(env, "TMPDIR") : undefined;
    return tmp !== undefined && isCheck(tmp, "tsxTmpdir");
  };
  const isPath = (n: ts.Node): n is ts.CallExpression => ts.isCallExpression(n) && /^(?:path\.)?(?:join|resolve)$/.test(n.expression.getText());
  /** tsx's command line: the path of its file, or its bare name where a command stands. After --import that name is the loader, which opens no socket. */
  const isCommand = (n: ts.Node): boolean => {
    if (isPath(n)) return !isPath(n.parent) && TSX.test(n.arguments.filter(ts.isStringLiteralLike).map((a) => a.text).join("/"));
    if (!ts.isStringLiteralLike(n) && !ts.isTemplateHead(n) && !ts.isTemplateMiddleOrTemplateTail(n)) return false;
    if (n.text !== "tsx") return TSX.test(n.text) && !isPath(n.parent);
    if (ts.isArrayLiteralExpression(n.parent)) return n.parent.elements[n.parent.elements.indexOf(n as ts.Expression) - 1]?.getText() !== '"--import"';
    return ts.isCallExpression(n.parent) && /(?:spawn|exec)\w*$/i.test(n.parent.expression.getText());
  };
  const symbolOf = (n: ts.Node) => {
    if (ts.isShorthandPropertyAssignment(n.parent)) return checker.getShorthandAssignmentValueSymbol(n.parent);
    return ts.isExportSpecifier(n.parent) ? checker.getExportSpecifierLocalTargetSymbol(n.parent) : checker.getSymbolAtLocation(n);
  };
  const follow = (from: ts.Node): void => {
    let n = from;
    while (PASSES.has(n.parent.kind) || isPath(n.parent)) n = n.parent;
    const to = n.parent;
    if ((ts.isCallExpression(to) || ts.isNewExpression(to)) && n !== to.expression) return place(to, startChecked(to));
    if (!(ts.isVariableDeclaration(to) || ts.isParameter(to)) || !ts.isIdentifier(to.name) || ts.getCombinedModifierFlags(to) & ts.ModifierFlags.Export) return place(from, false);
    const held = to.name;
    for (const use of nodes) if (ts.isIdentifier(use) && use !== held && use.text === held.text && symbolOf(use) === symbolOf(held)) follow(use);
  };
  /** Code that is given as text: the path has to be the checked value that follows. */
  const inText = (n: ts.Node, piece: string, next?: ts.Expression): void => {
    for (const m of piece.matchAll(LISTENS)) {
      let checked = false;
      const look = (e: ts.Node): void => { checked ||= isCheck(e, "openedSocket"); ts.forEachChild(e, look); };
      if (next !== undefined && m.index + m[0].length === piece.length) look(next);
      place(n, checked);
    }
  };

  for (const n of nodes) {
    if (isCommand(n)) follow(n);
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "listen" && n.arguments[0] !== undefined) {
      const at = n.arguments[0];
      if (!ts.isNumericLiteral(at) && at.getText() !== "port") place(n, isCheck(at, "openedSocket"));
    }
    if (ts.isPropertyAssignment(n) && n.name.getText() === "sockPath" && !ts.isStringLiteralLike(n.initializer)) place(n, isCheck(n.initializer, "openedSocket"));
    // The relay connects to that path and does not listen on it.
    if (ts.isShorthandPropertyAssignment(n) && n.name.text === "sockPath" && !/^startRelay\(/.test(n.parent.parent.getText())) place(n, false);
    if (ts.isStringLiteralLike(n)) inText(n, n.text);
    if (ts.isTemplateExpression(n)) [n.head, ...n.templateSpans.map((x) => x.literal)].forEach((piece, i) => inText(n, piece.text, n.templateSpans[i]?.expression));
  }
  return { opens, unchecked };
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

  it("every call that starts tsx's command line, or opens a socket on a path, passes it through test/helpers/socket-room.ts itself, and its file has entries", () => {
    /** These listen, but on nothing that is below TMPDIR and long. */
    const NOT_BELOW_TMPDIR = [
      "test/cli/commands/handover-lines-goldens.test.ts", // a bare file name, from inside its directory
      "test/core/handover-selection.test.ts", // a bare file name, from inside its directory
      "test/tooling/release-gate-socket-budget.test.ts", // this file: the rows below are text
    ];
    const files: string[] = [];
    const unchecked: string[] = [];
    const walk = (dir: string): void => {
      for (const d of readdirSync(join(PKG, dir), { withFileTypes: true })) {
        const file = `${dir}/${d.name}`;
        // test/fixtures holds projects that the tests read, not code that they run here.
        if (d.isDirectory()) { if (file !== "test/fixtures") walk(file); continue; }
        if (!/\.m?[jt]s$/.test(file) || NOT_BELOW_TMPDIR.includes(file)) continue;
        const code = text(file);
        if (!/\btsx\b|listen|sockPath/.test(code)) continue;
        const places = socketPlaces(file, code);
        if (places.opens > 0) files.push(file);
        unchecked.push(...places.unchecked);
      }
    };
    walk("test");
    expect(unchecked).toEqual([]);
    expect(files.sort()).toEqual([...new Set(SOCKET_PATHS.map((e) => e.file))].sort());
  });

  const add = (line: string) => (code: string) => `${code}\n${line}\n`;
  const swap = (from: string | RegExp, to: string) => (code: string) => code.replace(from, to);
  const CHECK = /TMPDIR: (tsxTmpdir\(import\.meta\.url, [\w.]+(?:\(\))?\))/;
  it.each([
    ["one of several starts without its check", "test/tooling/onboarding-eval-judge-runner.test.ts", swap(/\{ \.\.\.envFor\(r\), TMPDIR: [^}]+\}/, "envFor(r)")],
    ["a deeper TMPDIR, with the check under another name", "test/tooling/t538-s5a-variants.test.ts", swap(CHECK, 'TMPDIR: join(dir, "deep"), CHECKED: $1')],
    ["a spread after the check, which can replace it", "test/autonomous/lens-harness/coverage-review-lock.test.ts", swap(CHECK, "TMPDIR: $1, ...env")],
    ["a second TMPDIR after the check", "test/core/project-lock.test.ts", swap(CHECK, "TMPDIR: $1, TMPDIR: dir")],
    ["options after the environment, which can replace it", "test/tooling/t538-fault-race.test.ts", swap(/(env: \{[^}]+\}) \}/, "$1, ...options }")],
    ["one of two environments without its check", "test/tooling/t538-fault-race.test.ts", add("spawn(TSX, [script], quick ? { env: { ...env, TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } } : { env });")],
    ["the check with another file's entries", "test/skill/priming-cost.test.ts", swap("tsxTmpdir(import.meta.url,", "tsxTmpdir(OTHER_FILE,")],
    ["a use more of the constant that holds the command line", "test/skill/priming-cost.test.ts", add("execFile(process.execPath, [TSX_CLI, SCRIPT_PATH], { env });")],
    ["a use more of a list that holds it", "test/tooling/t538-2b-serve.test.ts", add("const line = [TSX, COLLECT];\nspawn(process.execPath, line, { env });")],
    ["a command line in place, its child kept in a constant that nobody reads", "test/tooling/t538-fault-race.test.ts", add('const child = spawn(join(PKG, "node_modules", ".bin", "tsx"), [script]);')],
    ["a command line in a shell's string", "test/tooling/t538-fault-race.test.ts", add('execSync("npx tsx script.ts");')],
    ["the command by its name", "test/tooling/t538-fault-race.test.ts", add('spawn("tsx", [script]);')],
    ["npx with options", "test/tooling/t538-fault-race.test.ts", add('spawn("npx", ["--no-install", "tsx", script]);')],
    ["a command line that leaves the file", "test/tooling/t538-fault-race.test.ts", add("export { TSX };")],
    ["a command line that a function returns", "test/tooling/t538-fault-race.test.ts", add("const cli = () => TSX;")],
    ["npx without its check", "test/cli/session-guard-fallback.test.ts", swap(/(\["tsx", generatorPath, "--stdout"\]), [^;]+;/, "$1);")],
    ["a socket more", "test/bus/codex-app-server.test.ts", add('other.listen(join(dir, "app-server-control.sock"));')],
    ["a proxy more", "test/tooling/t538-proxy.test.ts", add('startProxy({ sockPath: join(root, "s", "proxy.sock") });')],
    ["a proxy more, its path under the member's own name", "test/tooling/t538-proxy.test.ts", add("startProxy({ sockPath });")],
    ["a path in code that is given as text", "test/tooling/t538-proxy.test.ts", swap('JSON.stringify(openedSocket(import.meta.url, join(root, "s", "p.sock")))', 'JSON.stringify(join(root, "s", "p.sock"))')],
  ])("finds %s", (_name, file, change) => {
    const code = text(file);
    const changed = change(code);
    expect(changed).not.toBe(code);
    expect([socketPlaces(file, code).unchecked.length, socketPlaces(file, changed).unchecked.length]).toEqual([0, 1]);
  });

  it("lets a start and a socket more through, each with its own check", () => {
    const more = {
      "test/tooling/t538-fault-race.test.ts": "spawn(TSX, [script], { env: { ...env, TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });",
      "test/tooling/t538-proxy.test.ts": 'startProxy({ sockPath: openedSocket(import.meta.url, join(root, "s", "p.sock")) });',
    };
    for (const [file, line] of Object.entries(more)) {
      const { opens, unchecked } = socketPlaces(file, text(file));
      expect([unchecked, socketPlaces(file, add(line)(text(file)))]).toEqual([[], { opens: opens + 1, unchecked: [] }]);
    }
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
