// Types for scripts/build-eval.mjs (T-538 S5a), so the tests that import it type-check.
export declare const EVAL_DIST: string;
export declare const HELPER_INPUTS: readonly string[];
export declare const EVAL_METAFILE: string;
export declare function bundleClosure(metafile: unknown, output: string): string[];
export declare function helperClosure(root: string): string[];
export declare const EVAL_INPUTS: readonly string[];
export declare function evalInputDigest(root: string): string;
export declare function builtDigest(root: string): string | null;
export declare const EVAL_LOCK: string;
/** Safe under concurrent callers: one builder under EVAL_LOCK, a temp build swapped in whole. `build` and `lockWaitMs` are test seams. */
export declare function buildEval(
  root: string,
  options?: { force?: boolean; build?: (root: string, outDir: string) => Promise<void>; lockWaitMs?: number },
): Promise<{ digest: string; built: boolean }>;
