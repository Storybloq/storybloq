/**
 * T-570 slice 3 (1b): the room a socket path leaves for the suite's TMPDIR
 * (scripts/release-gate/socket-budget.mjs). The limit is counted from a table
 * of every socket the package's tests open below TMPDIR, so the table is held
 * to the test files here, and the limit to complete socket paths.
 *
 * What the inventory of those files finds:
 * - It reads every source file under test/ (ts, mts, cts, js, mjs, cjs, tsx,
 *   jsx) except this one and what is in test/fixtures.
 * - A place is (a) a call that is given tsx's command line, directly or
 *   through names of the same file: any text or path with the word tsx, alone or
 *   with the CLI's file after it. A file's ending (.tsx), a name that goes on
 *   after the word (tsx-501), another file of the package (tsx/esm) and the word
 *   right after --import, the loader, which opens no socket, are not the
 *   command; (b) a call of .listen on anything but TCP, which is a number, a
 *   name such as port, PORT, relayPort or RELAY_PORT, or options that have a
 *   port and nothing that is or can be a path; (c) an object with a sockPath
 *   member.
 * - A string or a template that has a .listen or a sockPath in it is read as code,
 *   and (b) and (c) hold there as they do in the file. What a template puts in as
 *   JSON.stringify(value) counts as that value, at the place where it is put in.
 *   Each .listen and each sockPath in such a text has to be one that these rules
 *   judge, the name in a call or of a member of an object. Any other is reported,
 *   such as one in what reads there as a label, a comment, a regular expression or
 *   a string: a string in a text is not read as code of its own. A .listen there
 *   can have white space and comments after its dot, and what is put in right
 *   before a listen can end with the dot. In a text that cannot be read, each is
 *   reported: one with a syntax error, one with anything else put in, and one with
 *   JSON put in where it is no value of its own. Only the quoted name of a member
 *   that (c) judges in the file is no such text.
 * - An expectation, an error and the name of a row or a suite only say the word
 *   tsx and are no places. A table of rows is one, because it hands the word on.
 * - It is checked only when the value that counts is itself the call of
 *   tsxTmpdir or openedSocket: the last TMPDIR of the last env in the call's
 *   own options, the argument or the last path of a listen, the last sockPath.
 *   A branch, a name, a spread or a computed member after it: not checked.
 * - The options of a start are the innermost object around the command line that
 *   can have an env, and from there out to the argument there are only members by
 *   name; a branch, a list or a spread on that way is reported. When the command
 *   line is an argument of its own, the options are another argument itself, and
 *   only one may be left that could be them. The command line, a list and
 *   process.execPath cannot, with no object in them or in what a name for the
 *   command line holds.
 * - In the argument that holds the command line, or in the options argument when
 *   the command line is an argument of its own, the options are the only object
 *   that can have an env, apart from what is inside the options' own env. Any
 *   other such object is reported, wherever it sits.
 * - An object with a sockPath is checked only as an argument of startProxy or
 *   main, which open it. One that a name holds, or that goes into another object
 *   or call, can lose its path there.
 * - What the scan cannot follow is reported and never skipped, such as a
 *   command line that leaves the file, or one that a name holds together with
 *   an object that can have an env.
 * - Four shapes it knows: the third argument of sealedNpm is the function that
 *   checks the directory it makes; a listen on bareSocketName and a sockPath
 *   that is a literal string are not below TMPDIR; startRelay connects to its
 *   sockPath.
 * Its limits: a child that a script starts when a test runs that script; a
 * command line, or code as text, put together at run time or by a template's tag;
 * a command line imported from outside test/; another env that a start gets by a
 * name or from a call, beside the checked one; shell scripts; HTML comments, which
 * a script can have and the parser here does not know; tsx, listen or sockPath
 * with an escaped letter; a listen in another form, such as
 * server["listen"](path); outside a text also server.listen.call(server, path)
 * and options.sockPath = path.
 * The scan is the only control. What it misses is not caught at run time: node
 * cuts a socket path that is too long without an error. Such a test can pass on
 * the cut name. It can fail when two names are the same up to the cut: the
 * address is in use, or the wrong server answers. A server whose process ends
 * without closing it leaves its file under the cut name, which can be in a
 * parent directory that the test's own cleanup does not remove. And a tsx child
 * without TMPDIR opens its socket in the shared /tmp, which the gate does not
 * detect (ISS-1546).
 */
import { describe, it, expect } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { SOCKET_PATHS, SOCKET_PATH_LIMIT, socketSuffix, tmpdirLimit, type SocketPath } from "../../scripts/release-gate/socket-budget.mjs";
import { bareSocketName, counted } from "../helpers/socket-room.js";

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
/** tsx's command line in a text: the word, alone or with the CLI's file after it. Not a file's ending, a name that goes on after the word, another file of the package or the loader. */
const TSX = /(?<!--import[ =]|\.)\btsx(?:\/(?:dist\/)?cli(?:\.\w+)?)?\b(?![-/])/;
/**
 * The words that (b) and (c) are about, in a text: sockPath, and a listen after its dot or after something put in. For a
 * listen the match is only what it comes after, and the group has the white space and the comments between the two, so
 * that a word in such a comment has a match of its own. One lookahead would try every way to split a row of comments.
 */
const WORDS = /(?:\.|"\$put\d+")(?=((?:\s|\/\*.*?\*\/|\/\/.*?[\n\r\u2028\u2029])*))(?=\1listen\b)|\bsockPath\b/gs;

/** A member's name, quoted or not; undefined for a spread and for a computed name, which can be any. */
const nameOf = (p: ts.ObjectLiteralElementLike): string | undefined => (p.name === undefined || ts.isComputedPropertyName(p.name) ? undefined : p.name.text);
/** The value that `name` has in the end: undefined when a later member could replace it. */
function last(o: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  const m = [...o.properties].reverse().find((p) => [name, undefined].includes(nameOf(p)));
  return m !== undefined && nameOf(m) === name && ts.isPropertyAssignment(m) ? m.initializer : undefined;
}
const isCallOf = (n: ts.Node, name: string): n is ts.CallExpression => ts.isCallExpression(n) && n.expression.getText() === name;
const isCheck = (n: ts.Node | undefined, by: string): boolean => n !== undefined && isCallOf(n, by) && n.arguments[0]?.getText() === "import.meta.url";
/** `n` is itself an argument of startProxy or main, which open their sockPath, called by that name or as a member. */
const isForProxy = (n: ts.Node): boolean => ts.isCallExpression(n.parent) && /(?:^|\.)(?:startProxy|main)$/.test(n.parent.expression.getText());
const isPath = (n: ts.Node): n is ts.CallExpression => ts.isCallExpression(n) && /^(?:path\.)?(?:join|resolve)$/.test(n.expression.getText());
const isPort = (n: ts.Node): boolean => ts.isNumericLiteral(n) || ((ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) && /(?:^|\.)(?:port|PORT)$|Port$|_PORT$/.test(n.getText()));

/** A text, or a path put together from texts, that names tsx's command line. */
function isCommand(n: ts.Node): boolean {
  if (isPath(n)) return TSX.test(n.arguments.filter(ts.isStringLiteralLike).map((a) => `/${a.text}`).join(""));
  if (!ts.isStringLiteralLike(n) && !ts.isTemplateHead(n) && !ts.isTemplateMiddleOrTemplateTail(n)) return false;
  return !isPath(n.parent) && TSX.test(n.text);
}
function isAfterImport(n: ts.Node): boolean {
  if (!ts.isArrayLiteralExpression(n.parent)) return false;
  const before = n.parent.elements[n.parent.elements.indexOf(n as ts.Expression) - 1];
  return before !== undefined && ts.isStringLiteralLike(before) && before.text === "--import";
}

/** `is` holds for `n` or for something in it. */
const some = (n: ts.Node, is: (x: ts.Node) => boolean): boolean => is(n) || ts.forEachChild(n, (x) => some(x, is)) === true;
const mayHaveEnv = (n: ts.Node): n is ts.ObjectLiteralExpression => ts.isObjectLiteralExpression(n) && n.properties.some((p) => ["env", undefined].includes(nameOf(p)));
/** The child that `start` starts gets a checked TMPDIR. `from` is where the call is given the command line; `inObject`: by a name that holds an object with it. */
function isStartChecked(start: ts.CallExpression | ts.NewExpression, from: ts.Node, inObject: boolean): boolean {
  const given = [...(start.arguments ?? [])];
  if (given.some(ts.isSpreadElement)) return false;
  if (isCallOf(start, "sealedNpm")) return given[2] !== undefined && ts.isArrowFunction(given[2]) && isCheck(given[2].body, "tsxTmpdir");
  const isAround = (a: ts.Node): boolean => a.pos <= from.pos && from.end <= a.end;
  // The command line, a list and process.execPath cannot be the options, unless an object is in them. One argument has to be left.
  const [own, ...others] = given.filter((a) => some(a, ts.isObjectLiteralExpression) || (isAround(a) ? inObject : !(ts.isArrayLiteralExpression(a) || a.getText() === "process.execPath")));
  if (own === undefined || others.length > 0) return false;
  // It is the options or, when the command line is in it, has them: the innermost object around that line which can have an env, a member by its name.
  const around: ts.Node[] = [];
  for (let n: ts.Node = isAround(own) ? from : own; n !== start; n = n.parent) around.push(n);
  const options = around.find(mayHaveEnv);
  if (options === undefined || !around.slice(around.indexOf(options)).every((n) => ts.isObjectLiteralExpression(n) || ts.isPropertyAssignment(n))) return false;
  const env = last(options, "env");
  const hasOther = (n: ts.Node): boolean => n !== env && ((n !== options && mayHaveEnv(n)) || ts.forEachChild(n, hasOther) === true);
  return env !== undefined && ts.isObjectLiteralExpression(env) && isCheck(last(env, "TMPDIR"), "tsxTmpdir") && !hasOther(own);
}

/** `to` only says what it is given: an expectation, an error, and a row or a suite that is given the text itself, its name. A table of rows hands it on. */
function isOnlySaid(to: ts.CallExpression | ts.NewExpression, given: ts.Node): boolean {
  const by = to.expression.getText();
  return /^(?:expect|Error)\b/.test(by) || (/^(?:it|describe)\b/.test(by) && ts.isStringLiteralLike(given));
}

const treeOf = (name: string, code: string): ts.SourceFile => ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true);
function nodesOf(tree: ts.SourceFile): ts.Node[] {
  const nodes: ts.Node[] = [];
  const add = (n: ts.Node): void => { nodes.push(n); ts.forEachChild(n, add); };
  add(tree);
  return nodes;
}
/** A program of that tree alone. */
function programOf(tree: ts.SourceFile): ts.Program {
  const options: ts.CompilerOptions = { allowJs: true, noLib: true, noResolve: true };
  return ts.createProgram([tree.fileName], options, { ...ts.createCompilerHost(options), getSourceFile: (name) => (name === tree.fileName ? tree : undefined) });
}

/** The nodes of code. In a text, `values` has what a template puts in, by the node that stands for it. */
type Code = { nodes: ts.Node[]; values: Map<ts.Node, ts.Expression> };
/** What a template puts in, and the place in its text of the string that stands for it. */
type Put = { value: ts.Expression; start: number; end: number };
/** `text` read as code. Undefined: it cannot be read so, see the top. */
function readText(text: string, puts: Put[]): Code | undefined {
  const tree = treeOf("text.ts", text);
  const nodes = nodesOf(tree);
  const values: Code["values"] = new Map();
  for (const { value, start, end } of puts) {
    // A string that is a member's name is no value.
    const n = nodes.find((x) => ts.isStringLiteral(x) && x.getStart() === start && x.getEnd() === end && (x.parent as ts.NamedDeclaration).name !== x);
    if (n === undefined || !isCallOf(value, "JSON.stringify") || value.arguments.length !== 1) return undefined;
    values.set(n, value.arguments[0]!);
  }
  return programOf(tree).getSyntacticDiagnostics(tree).length > 0 ? undefined : { nodes, values };
}

/** The places of one file, by the rules at the top: how many there are, and where the unchecked ones are. */
function socketPlaces(file: string, code: string): { opens: number; unchecked: string[] } {
  const source = treeOf(file, code);
  const nodes = nodesOf(source);
  // Most files hold no command line in a name, and then need none.
  let checker: ts.TypeChecker | undefined;

  let opens = 0;
  const unchecked: string[] = [];
  const place = (n: ts.Node, checked: boolean): void => {
    opens += 1;
    if (!checked) unchecked.push(`${file}:${source.getLineAndCharacterOfPosition(n.getStart()).line + 1}`);
  };

  const symbolOf = (n: ts.Node) => {
    checker ??= programOf(source).getTypeChecker();
    if (ts.isShorthandPropertyAssignment(n.parent)) return checker.getShorthandAssignmentValueSymbol(n.parent);
    return ts.isExportSpecifier(n.parent) ? checker.getExportSpecifierLocalTargetSymbol(n.parent) : checker.getSymbolAtLocation(n);
  };
  /** From a command line to the call that is given it, through the names that hold it. `bare`: it is the word and nothing else; `inObject`: a name holds an object with it. */
  const follow = (from: ts.Node, bare: boolean, inObject: boolean): void => {
    if (bare && isAfterImport(from)) return;
    let n = from;
    while (PASSES.has(n.parent.kind) || isPath(n.parent)) n = n.parent;
    const to = n.parent;
    if ((ts.isCallExpression(to) || ts.isNewExpression(to)) && n !== to.expression) return isOnlySaid(to, n) ? undefined : place(to, isStartChecked(to, from, inObject));
    if (!(ts.isVariableDeclaration(to) || ts.isParameter(to)) || !ts.isIdentifier(to.name) || some(n, mayHaveEnv) || ts.getCombinedModifierFlags(to) & ts.ModifierFlags.Export) return place(from, false);
    const held = to.name;
    for (const use of nodes) if (ts.isIdentifier(use) && use !== held && use.text === held.text && symbolOf(use) === symbolOf(held)) follow(use, bare, inObject || some(n, ts.isObjectLiteralExpression));
  };
  /** Rules (b) and (c) in the file, or in the text that `textAt` has, which is what is reported then. Gives the names that they judged. */
  const openings = (code: Code, textAt?: ts.Node): ts.Node[] => {
    const judged: ts.Node[] = [];
    const valueOf = (n: ts.Expression | undefined): ts.Expression | undefined => (n && code.values.get(n)) ?? n;
    const listen = (n: ts.Node, at: ts.Expression): void => {
      if (!ts.isObjectLiteralExpression(at)) return isPort(at) || isCallOf(at, "bareSocketName") ? undefined : place(n, isCheck(at, "openedSocket"));
      const names = at.properties.map(nameOf);
      if (!names.includes("port") || names.includes("path") || names.includes(undefined)) place(n, isCheck(valueOf(last(at, "path")), "openedSocket"));
    };
    for (const n of code.nodes) {
      const at = textAt ?? n;
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "listen") {
        judged.push(n.expression.name);
        if (n.arguments[0] !== undefined) listen(at, valueOf(n.arguments[0])!);
      }
      const paths = ts.isObjectLiteralExpression(n) ? n.properties.filter((p) => nameOf(p) === "sockPath") : [];
      judged.push(...paths.map((p) => p.name!));
      if (paths.length > 0 && !isCallOf(n.parent, "startRelay")) {
        const path = valueOf(last(n as ts.ObjectLiteralExpression, "sockPath"));
        if (path === undefined || !ts.isStringLiteralLike(path)) place(at, isForProxy(n) && isCheck(path, "openedSocket"));
      }
    }
    return judged;
  };
  /** The same for a text of the file. Each of the words in it has to be a name that the rules judged. */
  const inText = (n: ts.Node, text: string, puts: Put[]): void => {
    const words = new Set([...text.matchAll(WORDS)].map((m) => (m[1] === undefined ? m.index : m.index + m[0].length + m[1].length)));
    if (words.size === 0) return;
    const code = readText(text, puts);
    const judged = code === undefined ? [] : openings(code, n);
    for (const at of words) if (!judged.some((x) => x.getStart() <= at && at < x.getEnd())) place(n, false);
  };

  const judged = openings({ nodes, values: new Map() });
  for (const n of nodes) {
    if (isCommand(n)) follow(n, ts.isStringLiteralLike(n) && n.text === "tsx", false);
    if (ts.isStringLiteralLike(n) && !judged.includes(n)) inText(n, n.text, []);
    if (ts.isTemplateExpression(n)) {
      let text = n.head.text;
      const puts: Put[] = [];
      for (const { expression: value, literal } of n.templateSpans) {
        const start = text.length;
        text += `"$put${puts.length}"`;
        puts.push({ value, start, end: text.length });
        text += literal.text;
      }
      inText(n, text, puts);
    }
  }
  return { opens, unchecked };
}

/** The files under `root`/test that have places, and every place that is not checked. */
function inventory(root: string): { files: string[]; unchecked: string[] } {
  const files: string[] = [];
  const unchecked: string[] = [];
  const walk = (dir: string): void => {
    for (const d of readdirSync(join(root, dir), { withFileTypes: true })) {
      const file = `${dir}/${d.name}`;
      // This file's rows are text with places in it.
      if (file === "test/fixtures" || file === "test/tooling/release-gate-socket-budget.test.ts") continue;
      if (d.isDirectory()) { walk(file); continue; }
      if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
      const code = readFileSync(join(root, file), "utf-8");
      // An escape can touch the word, as in "\ntsx".
      if (!/tsx|listen\b|sockPath/.test(code)) continue;
      const places = socketPlaces(file, code);
      if (places.opens > 0) files.push(file);
      unchecked.push(...places.unchecked);
    }
  };
  walk("test");
  return { files: files.sort(), unchecked: unchecked.sort() };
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
    expect(inventory(PKG)).toEqual({ files: [...new Set(SOCKET_PATHS.map((e) => e.file))].sort(), unchecked: [] });
  });

  it("reads every kind of source file under test/, but nothing in test/fixtures", () => {
    const root = mkdtempSync(join(tmpdir(), "inventory-"));
    try {
      const kinds = ["cjs", "cts", "js", "jsx", "mjs", "mts", "ts", "tsx"];
      for (const dir of ["test/helpers", "test/fixtures", "test/core/fixtures"]) {
        mkdirSync(join(root, dir), { recursive: true });
        for (const kind of kinds) writeFileSync(join(root, dir, `worker.${kind}`), 'require("node:child_process").execSync("cd pkg\\ntsx script.ts", { env: {} });\n');
      }
      const files = ["test/core/fixtures", "test/helpers"].flatMap((dir) => kinds.map((kind) => `${dir}/worker.${kind}`));
      expect(inventory(root)).toEqual({ files, unchecked: files.map((file) => `${file}:1`) });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  const add = (line: string) => (code: string) => `${code}\n${line}\n`;
  const swap = (from: string | RegExp, to: string) => (code: string) => code.replace(from, to);
  const CHECK = /TMPDIR: (tsxTmpdir\(import\.meta\.url, [\w.]+(?:\(\))?\))/;
  const IN_TEXT = 'JSON.stringify(openedSocket(import.meta.url, join(root, "s", "p.sock")))';
  const CHECKED = "JSON.stringify(openedSocket(import.meta.url, path))";
  it.each([
    ["one of several starts without its check", "test/tooling/onboarding-eval-judge-runner.test.ts", swap(/\{ \.\.\.envFor\(r\), TMPDIR: [^}]+\}/, "envFor(r)")],
    ["a deeper TMPDIR, with the check under another name", "test/tooling/t538-s5a-variants.test.ts", swap(CHECK, 'TMPDIR: join(dir, "deep"), CHECKED: $1')],
    ["a spread after the check, which can replace it", "test/autonomous/lens-harness/coverage-review-lock.test.ts", swap(CHECK, "TMPDIR: $1, ...env")],
    ["a second TMPDIR after the check", "test/core/project-lock.test.ts", swap(CHECK, "TMPDIR: $1, TMPDIR: dir")],
    ["options after the environment, which can replace it", "test/tooling/t538-fault-race.test.ts", swap(/(env: \{[^}]+\}) \}/, "$1, ...options }")],
    ["one of two environments without its check", "test/tooling/t538-fault-race.test.ts", add("spawn(TSX, [script], quick ? { env: { ...env, TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } } : { env });")],
    ["the check with another file's entries", "test/skill/priming-cost.test.ts", swap("tsxTmpdir(import.meta.url,", "tsxTmpdir(OTHER_FILE,")],
    ["the check for a socket where a TMPDIR goes", "test/tooling/t538-fault-race.test.ts", add("spawn(TSX, [script], { env: { TMPDIR: openedSocket(import.meta.url, tmpdir()) } });")],
    ["a use more of the constant that holds the command line", "test/skill/priming-cost.test.ts", add("execFile(process.execPath, [TSX_CLI, SCRIPT_PATH], { env });")],
    ["a use more of a list that holds it", "test/tooling/t538-2b-serve.test.ts", add("const line = [TSX, COLLECT];\nspawn(process.execPath, line, { env });")],
    ["a command line in place, its child kept in a constant that nobody reads", "test/tooling/t538-fault-race.test.ts", add('const child = spawn(join(PKG, "node_modules", ".bin", "tsx"), [script]);')],
    ["a command line in a shell's string", "test/tooling/t538-fault-race.test.ts", add('execSync("npx --package typescript tsx script.ts");')],
    ["a check in one branch of a TMPDIR", "test/tooling/t538-fault-race.test.ts", add("spawn(TSX, [script], { env: { TMPDIR: quick ? tsxTmpdir(import.meta.url, tmpdir()) : other } });")],
    ["a check in one branch of the options", "test/tooling/t538-fault-race.test.ts", add("spawn(TSX, [script], quick ? { env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } } : options);")],
    ["a check in one branch of the options, with the command in it", "test/tooling/t538-fault-race.test.ts", add("start(quick ? { command: TSX, env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } } : options);")],
    ["the same after a logical or", "test/tooling/t538-fault-race.test.ts", add("start(options || { command: TSX, env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });")],
    ["the same in a member of the options", "test/tooling/t538-fault-race.test.ts", add("start({ worker: quick ? { command: TSX, env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } } : other });")],
    ["the same in a list", "test/tooling/t538-fault-race.test.ts", add("start([{ command: TSX, env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } }]);")],
    ["the same in a spread", "test/tooling/t538-fault-race.test.ts", add("start({ ...{ command: TSX, env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } }, ...options });")],
    ["a start whose options are a member of its argument, without its check", "test/tooling/t538-2b-serve.test.ts", swap("HOME: d, TMPDIR: tsxTmpdir(import.meta.url, d) }", "HOME: d, TMPDIR: d }")],
    ["an environment around the checked one", "test/tooling/t538-fault-race.test.ts", add("start({ worker: { command: TSX, env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } }, env });")],
    ["an environment in a member beside the checked one", "test/tooling/t538-fault-race.test.ts", add("start({ command: TSX, options: { env }, env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });")],
    ["an environment in the list of arguments, beside the checked one", "test/tooling/t538-fault-race.test.ts", add("start({ command: TSX, args: [{ env }], env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });")],
    ["an environment in another member of the options, with the command an argument of its own", "test/tooling/t538-fault-race.test.ts", add("spawn(TSX, [script], { env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) }, other: { env } });")],
    ["a check under a computed name", "test/tooling/t538-fault-race.test.ts", add("spawn(TSX, [script], { env: { [name]: tsxTmpdir(import.meta.url, tmpdir()) } });")],
    ["an environment beside the checked one", "test/tooling/t538-fault-race.test.ts", add("start({ command: TSX, env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } }, { env });")],
    ["options that are spread beside the command, inside those with the checked environment", "test/tooling/t538-fault-race.test.ts", add("start({ worker: { ...options, command: TSX }, env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });")],
    ["options by a name before the checked environment, which node takes first", "test/tooling/t538-fault-race.test.ts", add("spawn(TSX, options, { env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });")],
    ["options in an object with the command, beside the checked environment", "test/tooling/t538-fault-race.test.ts", add("start({ command: TSX, options: { env } }, { env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });")],
    ["options in a list with the command, beside the checked environment", "test/tooling/t538-fault-race.test.ts", add("start([TSX, { env }], { env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });")],
    ["the same, in an object that a second name holds", "test/tooling/t538-fault-race.test.ts", add("const first = { command: TSX, options };\nconst held = first;\nstart(held, { env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });")],
    ["a name that holds an environment of its own with the command", "test/tooling/t538-fault-race.test.ts", add("const held = { worker: { command: TSX, env: {} } };\nstart({ ...held, env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });")],
    ["arguments that are spread before the checked environment", "test/tooling/t538-fault-race.test.ts", add("spawn(...[TSX, [script], options], { env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });")],
    ["the command by its name", "test/tooling/t538-fault-race.test.ts", add('spawn("tsx", [script]);')],
    ["a name that holds the command's name", "test/tooling/t538-fault-race.test.ts", add('const runner = "tsx";\nspawn(runner, [script], { env: { PATH: bin } });')],
    ["the command's name in an object", "test/tooling/t538-fault-race.test.ts", add('start({ command: "tsx", args: [script] });')],
    ["the command's name in a shell's line", "test/tooling/t538-fault-race.test.ts", add('execSync("tsx script.ts");')],
    ["the same behind another program", "test/tooling/t538-fault-race.test.ts", add('execSync("CI=1 npm exec -- tsx script.ts");')],
    ["the command's name in a template", "test/tooling/t538-fault-race.test.ts", add("execSync(`tsx ${script}`);")],
    ["the command's name in a template after a value", "test/tooling/t538-fault-race.test.ts", add("execSync(`${first} && tsx ${script}`);")],
    ["the command's name with a version", "test/tooling/t538-fault-race.test.ts", add('spawn("npx", ["-y", "tsx@4", script]);')],
    ["the command's name in code that is given as text", "test/tooling/t538-fault-race.test.ts", add("writeFileSync(script, 'spawn(\"tsx\", [other]);');")],
    ["the command's name in a table of rows, which hands it on", "test/tooling/t538-fault-race.test.ts", add('it.each(["tsx"])("%s", (command) => spawn(command, [script]));')],
    ["the command's file by the name that the package gives it", "test/tooling/t538-fault-race.test.ts", add('spawn(process.execPath, [require.resolve("tsx/cli"), script]);')],
    ["the command below a directory that a name holds", "test/tooling/t538-fault-race.test.ts", add('spawn(join(bin, "tsx"), [script]);')],
    ["the command line's file after --import", "test/tooling/t538-fault-race.test.ts", add('spawn(process.execPath, ["--import", TSX, script], { env });')],
    ["npx with options", "test/tooling/t538-fault-race.test.ts", add('spawn("npx", ["--no-install", "tsx", script]);')],
    ["a command line that leaves the file", "test/tooling/t538-fault-race.test.ts", add("export { TSX };")],
    ["a command line that leaves it in a constant", "test/tooling/t538-fault-race.test.ts", add("export const line = [TSX, script];")],
    ["a command line that a function returns", "test/tooling/t538-fault-race.test.ts", add("const cli = () => TSX;")],
    ["npx without its check", "test/cli/session-guard-fallback.test.ts", swap(/(\["tsx", generatorPath, "--stdout"\]), [^;]+;/, "$1);")],
    ["npx with the check in another place", "test/cli/session-guard-fallback.test.ts", swap(/(\["tsx", generatorPath, "--stdout"\]), /, "$1, undefined, ")],
    ["a socket more", "test/bus/codex-app-server.test.ts", add('other.listen(join(dir, "app-server-control.sock"));')],
    ["a check in one branch of a listen", "test/bus/codex-app-server.test.ts", add("other.listen(quick ? openedSocket(import.meta.url, path) : path);")],
    ["a socket more, its path in options", "test/bus/codex-app-server.test.ts", add('other.listen({ port, path: join(dir, "app-server-control.sock") });')],
    ["a listen whose options have neither a port nor a path", "test/bus/codex-app-server.test.ts", add("other.listen({ fd });")],
    ["a listen whose options can get a path from elsewhere", "test/bus/codex-app-server.test.ts", add("other.listen({ port: 0, ...options });")],
    ["a listen on a name that only sounds like a port", "test/bus/codex-app-server.test.ts", add("other.listen(report);")],
    ["a socket below TMPDIR where one has a bare name", "test/core/handover-selection.test.ts", add('other.listen(join(tmpdir(), "deep", "s.sock"));')],
    ["the same in the other file that has one", "test/cli/commands/handover-lines-goldens.test.ts", add('other.listen(join(tmpdir(), "deep", "s.sock"));')],
    ["a proxy more", "test/tooling/t538-proxy.test.ts", add('startProxy({ sockPath: join(root, "s", "proxy.sock") });')],
    ["a proxy more, the member's name in quotes", "test/tooling/t538-proxy.test.ts", add('startProxy({ "sockPath": join(root, "s", "proxy.sock") });')],
    ["a proxy whose options are spread after the checked path", "test/tooling/t538-proxy.test.ts", swap("...rest, sockPath: openedSocket(import.meta.url, sock)", "sockPath: openedSocket(import.meta.url, sock), ...rest")],
    ["a checked path in an object that a name holds", "test/tooling/t538-proxy.test.ts", add("const base = { sockPath: openedSocket(import.meta.url, sock) };\nstartProxy({ ...base, ...options });")],
    ["a checked path in an object that is spread into another", "test/tooling/t538-proxy.test.ts", add("startProxy({ ...{ sockPath: openedSocket(import.meta.url, sock) }, ...options });")],
    ["a checked path in an object beside another, which can replace it", "test/tooling/t538-proxy.test.ts", add("startProxy(Object.assign({ sockPath: openedSocket(import.meta.url, sock) }, options));")],
    ["a proxy more, its path under the member's own name", "test/tooling/t538-proxy.test.ts", add("startProxy({ sockPath });")],
    ["a path in code that is given as text", "test/tooling/t538-proxy.test.ts", swap(IN_TEXT, 'JSON.stringify(join(root, "s", "p.sock"))')],
    ["a check that goes to another member there", "test/tooling/t538-proxy.test.ts", add("const code = `startProxy({ sockPath: other, logPath: ${JSON.stringify(openedSocket(import.meta.url, path))} })`;")],
    ["a check in one branch there", "test/tooling/t538-proxy.test.ts", swap(IN_TEXT, `(quick ? ${IN_TEXT} : other)`)],
    ["options that are spread after the path there", "test/tooling/t538-proxy.test.ts", swap(`${IN_TEXT}}`, `${IN_TEXT}}, ...more`)],
    ["something put in after the path there, which can replace it", "test/tooling/t538-proxy.test.ts", swap(`${IN_TEXT}}`, `${IN_TEXT}}, \${more}`)],
    ["a member's name in quotes there", "test/tooling/t538-proxy.test.ts", add('const code = `startProxy({ "sockPath": ${JSON.stringify(other)} })`;')],
    ["a listen there", "test/tooling/t538-proxy.test.ts", add('const code = "server.listen(path)";')],
    ["a listen there with a space before the parenthesis", "test/tooling/t538-proxy.test.ts", add('const code = "server.listen (path)";')],
    ["a listen there over several lines", "test/tooling/t538-proxy.test.ts", add("const code = `server.\n  listen\n  (\n    path)`;")],
    ["a listen there on a name that only begins like a port", "test/tooling/t538-proxy.test.ts", add('const code = "server.listen(port.path)";')],
    ["a path under the member's own name there, before a check", "test/tooling/t538-proxy.test.ts", add("const code = `startProxy({ sockPath,${JSON.stringify(openedSocket(import.meta.url, path))}: 1 })`;")],
    ["a checked path there in an object beside another, which can replace it", "test/tooling/t538-proxy.test.ts", add(`const code = \`startProxy(Object.assign({ sockPath: \${${CHECKED}} }, options))\`;`)],
    ["a longer path than the checked one there", "test/tooling/t538-proxy.test.ts", add(`const code = \`server.listen (\${${CHECKED}} + '.backup')\`;`)],
    ["another path after the check there", "test/tooling/t538-proxy.test.ts", add(`const code = \`startProxy({ sockPath: \${${CHECKED}} || other })\`;`)],
    ["a listen there with a comment before the parenthesis", "test/tooling/t538-proxy.test.ts", add('const code = "server.listen/* here */(path)";')],
    ["a listen there that is an optional call", "test/tooling/t538-proxy.test.ts", add('const code = "server.listen?.(path)";')],
    ["a listen in a string there, between a port and a proxy with its check", "test/tooling/t538-proxy.test.ts", add(`const code = \`one.listen(0); run('two.listen(path)'); startProxy({ sockPath: \${${CHECKED}} });\`;`)],
    ["a listen in what only reads as a comment there", "test/tooling/t538-proxy.test.ts", add("const code = 'ls /tmp/*.sock; node -e \"server.listen(path)\"; echo */';")],
    ["an object's text, which reads as a block with a label", "test/tooling/t538-proxy.test.ts", add('const code = "{ sockPath: path }";')],
    ["code in a member's name", "test/tooling/t538-proxy.test.ts", add("const lines = { 'server.listen(path)': run };")],
    ["a text that ends before the path", "test/tooling/t538-proxy.test.ts", add('const code = "server.listen(" + JSON.stringify(path) + ")";')],
    ["the same with comments after the dot", "test/tooling/t538-proxy.test.ts", add('const code = "server. // one\\n /* two */ listen(" + JSON.stringify(path) + ")";')],
    ["the same with a line comment that ends with a dot, once", "test/tooling/t538-proxy.test.ts", add('const code = "server.// one.\\nlisten(" + JSON.stringify(path) + ")";')],
    ...["\\r", "\\u2028", "\\u2029"].map((end): [string, string, (code: string) => string] =>
      [`a listen there after a line comment that ${end} ends`, "test/tooling/t538-proxy.test.ts", add(`const code = "server.// one${end}listen(path)";`)]),
    ["a path there in a comment between a dot and its listen", "test/tooling/t538-proxy.test.ts", add('const code = "server./* sockPath: unchecked */listen(0)";')],
    ["a listen there in such a comment", "test/tooling/t538-proxy.test.ts", add('const code = "server./* x.listen(path) */listen(0)";')],
    ["a listen there after something put in, which can end with the dot", "test/tooling/t538-proxy.test.ts", add("const code = `${server}listen(path)`;")],
    ["something put in there as a value that is not JSON", "test/tooling/t538-proxy.test.ts", add(`const code = \`startProxy({ sockPath: \${${CHECKED}}, logPath: \${log} })\`;`)],
    ["JSON put in there as a member's name, after the path", "test/tooling/t538-proxy.test.ts", add(`const code = \`startProxy({ sockPath: \${${CHECKED}}, \${JSON.stringify(name)}: other })\`;`)],
    ["JSON put into a string there", "test/tooling/t538-proxy.test.ts", add("const code = `startProxy({ sockPath: '${JSON.stringify(path)}' })`;")],
    ["a check there in JSON that a function can change", "test/tooling/t538-proxy.test.ts", add("const code = `server.listen(${JSON.stringify(openedSocket(import.meta.url, path), change)})`;")],
    ["a path there with the text that stands for a check in the same template", "test/tooling/t538-proxy.test.ts", add(`const code = \`server.listen("$put0"); const checked = \${${CHECKED}};\`;`)],
    ["a longer path there, a string that a backslash carries on into the check", "test/tooling/t538-proxy.test.ts", add(`const code = \`server.listen("abc\\\\\${${CHECKED}})\`;`)],
  ])("finds %s", (_name, file, change) => {
    const code = text(file);
    const changed = change(code);
    expect(changed).not.toBe(code);
    const { unchecked } = socketPlaces(file, changed);
    expect([socketPlaces(file, code).unchecked.length, unchecked.length]).toEqual([0, 1]);
    // It names the line of what was added.
    if (changed.startsWith(code)) expect(Number(unchecked[0]!.split(":")[1])).toBeGreaterThan(code.split("\n").length);
  });

  it.each([
    ["a start with its own check, its command in a path of a path", 1, "test/tooling/t538-fault-race.test.ts", 'spawn(resolve(join(bin, "tsx")), [script], { env: { ...env, TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });'],
    ["a name that holds the loader's name", 0, "test/tooling/t538-fault-race.test.ts", 'const loader = "tsx";\nspawn(process.execPath, ["--import", loader, script]);'],
    ["a start with its own check, beside node's path and lists", 1, "test/tooling/t538-fault-race.test.ts", 'run([], process.execPath, [TSX, script], { env: { TMPDIR: tsxTmpdir(import.meta.url, tmpdir()) } });'],
    ["the loader in a shell's line", 0, "test/tooling/t538-fault-race.test.ts", 'execSync("node --import tsx a.ts; node --import=tsx b.ts");'],
    ["the word in names of rows, expectations and errors", 0, "test/tooling/t538-fault-race.test.ts", 'describe("tsx", () => { it.each([1, 2])("of tsx, %i", () => { expect(saw, "no tsx").toEqual(["tsx"]); throw new Error("no tsx"); }); });'],
    ["a proxy with its own check", 1, "test/tooling/t538-proxy.test.ts", 'startProxy({ ...rest, "sockPath": openedSocket(import.meta.url, join(root, "s", "p.sock")) });'],
    ["a socket with its own check, in options", 1, "test/bus/codex-app-server.test.ts", 'other.listen({ ...options, path: openedSocket(import.meta.url, join(dir, "a.sock")) });'],
    ["options with a port", 0, "test/bus/codex-app-server.test.ts", 'one.listen({ port: 0, host: "127.0.0.1" }); two.listen({ port });'],
    ["ports in code that is given as text, with white space", 0, "test/tooling/t538-proxy.test.ts", 'const code = `one.listen (\n  0, host); two.listen( port );`;'],
    ["a port there after a dot and a comment", 0, "test/tooling/t538-proxy.test.ts", 'const code = "server. /* c */ listen(0)";'],
    ["many comments there after a dot that has no listen", 0, "test/tooling/t538-proxy.test.ts", `const code = "a.${"/* c */".repeat(32)}b; server.listen(0)";`],
    ["a check there after white space", 1, "test/tooling/t538-proxy.test.ts", 'const code = `server.listen (\n  ${JSON.stringify(openedSocket(import.meta.url, join(root, "s", "p.sock")))})`;'],
    ["a proxy there with its own check, in a module", 1, "test/tooling/t538-proxy.test.ts", `const code = \`import { startProxy } from \${JSON.stringify(file)};\\nstartProxy({ sockPath: \${${CHECKED}} });\`;`],
    ["a check there in options, and a port", 1, "test/tooling/t538-proxy.test.ts", `const code = \`one.listen({ path: \${${CHECKED}} }); two.listen(\${JSON.stringify(port)});\`;`],
    ["names of ports", 0, "test/bus/codex-app-server.test.ts", "one.listen(testPort); two.listen(TEST_PORT); three.listen(other.address().port);"],
  ])("lets %s through", (_name, more, file, line) => {
    const { opens, unchecked } = socketPlaces(file, text(file));
    expect([unchecked, socketPlaces(file, add(line)(text(file)))]).toEqual([[], { opens: opens + more, unchecked: [] }]);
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

  it("a socket's bare name, but no path under that helper, and no name of more bytes than a socket's path can have", () => {
    for (const name of ["a.sock", "a".repeat(103)]) expect(bareSocketName(name)).toBe(name);
    for (const path of ["/short/T/a.sock", "deep/a.sock", "deep\\a.sock"]) expect(() => bareSocketName(path)).toThrow(`${path} is not a bare name`);
    for (const name of ["a".repeat(104), "\u00e9".repeat(52)]) expect(() => bareSocketName(name)).toThrow(`${name} has 104 bytes and a socket's path at most 103`);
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
