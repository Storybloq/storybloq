/**
 * Runs the ISS-958 state-write scan on a worker thread (suite reliability). The scan is tens of seconds of
 * synchronous TypeScript checker work; on the vitest worker's own thread it starved the runner's RPC
 * ("[vitest-worker]: Timeout calling onTaskUpdate", an unhandled error that fails the run with every row passing).
 * Here it blocks only this thread. The program is built here (it cannot cross threads); the options arrive as
 * workerData and the result goes back by structured clone (strings, arrays, Maps). A failure is reported as a
 * message, never swallowed: the caller rejects with it.
 */
import { isMainThread, parentPort, threadId, workerData } from "node:worker_threads";
import ts from "typescript";
import { join } from "node:path";
import { scanStateWrites, type ScanOptions, type ScanResult } from "./_state-write-scanner.js";

export type ScanWorkerReply =
  | { readonly ok: true; readonly threadId: number; readonly result: ScanResult }
  | { readonly ok: false; readonly threadId: number; readonly message: string };

/** The TypeScript program over src, as tsconfig.json defines it. */
export function srcProgram(pkg: string): ts.Program {
  const configPath = join(pkg, "tsconfig.json");
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, pkg);
  return ts.createProgram(parsed.fileNames, { ...parsed.options, noEmit: true });
}

if (!isMainThread && parentPort) {
  const { pkg, opts } = workerData as { readonly pkg: string; readonly opts: ScanOptions };
  let reply: ScanWorkerReply;
  try {
    reply = { ok: true, threadId, result: scanStateWrites(srcProgram(pkg), opts) };
  } catch (e) {
    reply = { ok: false, threadId, message: e instanceof Error ? (e.stack ?? e.message) : String(e) };
  }
  parentPort.postMessage(reply);
}
