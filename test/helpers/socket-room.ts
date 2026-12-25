/**
 * T-570 slice 3 (1b): holds the sockets that the tests open to the table from which the release gate counts how long
 * TMPDIR may be (scripts/release-gate/socket-budget.mjs). A test passes the TMPDIR of every child it starts under
 * tsx's command line, and the path of every socket it opens itself below TMPDIR, through this file, and does so in the
 * call that starts the child or opens the socket, where nothing can replace it afterwards;
 * release-gate-socket-budget.test.ts finds those calls. A path the table does not have for that test is refused before
 * anything starts: one more directory, or the real spelling of TMPDIR where the table has the given one, takes bytes
 * that nobody has counted, and node cuts a socket path that is too long without an error.
 */
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { SOCKET_PATH_LIMIT, SOCKET_PATHS } from "../../scripts/release-gate/socket-budget.mjs";

const PKG = fileURLToPath(new URL("../..", import.meta.url));

/** Both spellings of the TMPDIR the file started with, read before a row can change it. */
const STARTED_WITH = { given: tmpdir(), real: realpathSync(tmpdir()) };

/** True when `rest` is `dir` with letters and digits for the X that stand for them. */
const hasShape = (dir: string, rest: string): boolean =>
  rest.length === dir.length && [...dir].every((c, i) => rest[i] === c || (c === "X" && /[A-Za-z0-9]/.test(rest[i]!)));

/** `path`, when the table has its shape for `file`, below the spelling of TMPDIR that the entry names. */
export function counted(file: string, tsx: boolean, path: string, start: { given: string; real: string } = STARTED_WITH): string {
  const known = SOCKET_PATHS.some((e) => {
    const below = e.real ? start.real : start.given;
    return e.file === file && e.tsx === tsx && path.startsWith(below) && hasShape(e.dir, path.slice(below.length));
  });
  // On Windows such a socket is a named pipe, outside every directory.
  if (known || process.platform === "win32") return path;
  throw new Error(`${file}: ${tsx ? "a tsx child's TMPDIR" : "a socket"} ${path} is not in the table of scripts/release-gate/socket-budget.mjs, so the gate has not counted its bytes`);
}

const testFile = (url: string): string => relative(PKG, fileURLToPath(url));

/** The TMPDIR of a child under tsx's command line, which opens a socket below it. `url` is the test's import.meta.url. */
export const tsxTmpdir = (url: string, dir: string): string => counted(testFile(url), true, dir);

/** The path of a socket that the test opens itself. */
export const openedSocket = (url: string, path: string): string => counted(testFile(url), false, path);

/** The name of a socket that the test opens in its current directory: the system gets the name alone, so TMPDIR takes no room from it, but the name has to fit too. */
export function bareSocketName(name: string): string {
  if (/[\\/]/.test(name)) throw new Error(`${name} is not a bare name: a socket's path goes through openedSocket`);
  if (Buffer.byteLength(name) > SOCKET_PATH_LIMIT) throw new Error(`${name} has ${Buffer.byteLength(name)} bytes and a socket's path at most ${SOCKET_PATH_LIMIT}`);
  return name;
}
