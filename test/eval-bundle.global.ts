/**
 * Suite reliability (T-570 gate): the evaluation bundle (.eval-dist/, built by
 * scripts/build-eval.mjs) is ensured ONCE, before any test file runs, so no
 * file depends on another file having built it first. buildEval is a no-op
 * when the recorded input digest is current (about 0.1 s); a cold build takes
 * about 0.7 s. It is safe under concurrent callers (a lock, a temp build and a
 * swap), so the files that still call buildEval themselves only find it current.
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const EVAL_BUNDLE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export default async function setup(): Promise<void> {
  const { buildEval } = (await import("../scripts/build-eval.mjs")) as { buildEval: (root: string) => Promise<{ built: boolean }> };
  await buildEval(EVAL_BUNDLE_ROOT);
}
