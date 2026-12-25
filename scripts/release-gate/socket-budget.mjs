// T-570 slice 3 (1b): how many bytes the suite's TMPDIR may have.
//
// A child under tsx's command line opens a Unix socket at <its TMPDIR>/tsx-<uid>/<pid>.pipe, and two test files open
// one of their own. macOS gives a socket path 104 bytes, the closing NUL included, and node cuts a longer path without
// an error: two children can then end on one name, and the second one dies (EADDRINUSE). So the room is COUNTED here,
// from every path the whole-package run opens below TMPDIR, and the launcher refuses to start above it.
//
// Plain JavaScript: launch.mjs runs before any TypeScript loader exists.

/** Bytes a macOS socket path can carry: sockaddr_un.sun_path is 104 with its NUL (Linux has 108). */
export const SOCKET_PATH_LIMIT = 103;

/** The widest process id: Linux allows 4194304; macOS stops at 99999. */
export const WIDEST_PID = "9999999";

/**
 * Every place a test of the package opens a socket below TMPDIR. `dir` is what the test adds to TMPDIR, six X standing
 * for the characters mkdtemp chooses. `tsx`: that directory is the TMPDIR of a tsx child, which adds its own folder and
 * socket; otherwise `dir` names the socket itself. `real`: the test resolves TMPDIR to its real path first.
 * Every call that starts tsx's command line or opens such a socket passes its path through test/helpers/socket-room.ts,
 * which refuses one that has no entry here; the table's own test finds those calls and holds each of them to that.
 */
export const SOCKET_PATHS = [
  { file: "test/autonomous/cancellation-intent.test.ts", dir: "/sbq-XXXXXX", tsx: true, real: false },
  { file: "test/autonomous/cancellation-intent.test.ts", dir: "/s-XXXXXX/sbq-XXXXXX", tsx: true, real: false },
  { file: "test/autonomous/lens-harness/coverage-review-lock.test.ts", dir: "", tsx: true, real: false },
  { file: "test/bus/codex-app-server.test.ts", dir: "/t489-ws-XXXXXX/app-server-control.sock", tsx: false, real: false },
  { file: "test/cli/session-guard-fallback.test.ts", dir: "/n-XXXXXX", tsx: true, real: false },
  { file: "test/core/project-lock.test.ts", dir: "", tsx: true, real: false },
  { file: "test/skill/priming-cost.test.ts", dir: "/pc-XXXXXX", tsx: true, real: false },
  { file: "test/tooling/onboarding-eval-judge-runner.test.ts", dir: "/jr-XXXXXX/tmp", tsx: true, real: false },
  { file: "test/tooling/t538-2b-serve.test.ts", dir: "/t538-2b-srv-XXXXXX", tsx: true, real: false },
  { file: "test/tooling/t538-client-home.test.ts", dir: "/ch-XXXXXX/tmp", tsx: true, real: true },
  { file: "test/tooling/t538-fault-race.test.ts", dir: "", tsx: true, real: false },
  { file: "test/tooling/t538-no-host-bypass.test.ts", dir: "/t538h-XXXXXX", tsx: true, real: true },
  { file: "test/tooling/t538-no-host-bypass.test.ts", dir: "/t538c-XXXXXX", tsx: true, real: true },
  { file: "test/tooling/t538-proxy.test.ts", dir: "/t538pXXXXXX/s/proxy.sock", tsx: false, real: false },
  { file: "test/tooling/t538-proxy.test.ts", dir: "/t538eXXXXXX/s/p.sock", tsx: false, real: false },
  { file: "test/tooling/t538-proxy.test.ts", dir: "/t538rXXXXXX/u.sock", tsx: false, real: false },
  { file: "test/tooling/t538-s3-launcher.test.ts", dir: "/s3-XXXXXX/work/tmp", tsx: true, real: false },
  { file: "test/tooling/t538-s5a-variants.test.ts", dir: "", tsx: true, real: false },
  { file: "test/tooling/t538-s5a-variants.test.ts", dir: "/t538p-XXXXXX", tsx: true, real: true },
  { file: "test/tooling/t538-s5a-variants.test.ts", dir: "/t538s-XXXXXX", tsx: true, real: true },
  { file: "test/tooling/t538-s5a-variants.test.ts", dir: "/t538v-XXXXXX", tsx: true, real: true },
  { file: "test/tooling/t538-signed-in-refusal.test.ts", dir: "/s0r-XXXXXX", tsx: true, real: true },
  { file: "test/tooling/t538-signed-in-refusal.test.ts", dir: "/s0s-XXXXXX", tsx: true, real: true },
];

/** What one entry adds to TMPDIR, down to the socket's own name. */
export function socketSuffix(entry, uid, pid = WIDEST_PID) {
  return entry.tsx ? `${entry.dir}/tsx-${uid}/${pid}.pipe` : entry.dir;
}

/**
 * The most bytes TMPDIR may have, for this user id and this system's two spellings of the temporary directory. A test
 * that resolves TMPDIR first opens its socket below the REAL spelling, so those paths also carry the difference.
 */
export function tmpdirLimit({ uid, alias, real }) {
  const extra = Buffer.byteLength(real) - Buffer.byteLength(alias);
  return SOCKET_PATH_LIMIT - Math.max(...SOCKET_PATHS.map((e) => Buffer.byteLength(socketSuffix(e, uid)) + (e.real ? extra : 0)));
}
