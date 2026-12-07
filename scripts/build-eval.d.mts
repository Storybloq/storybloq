// Types for scripts/build-eval.mjs (T-538 S5a), so the tests that import it type-check.
export declare const EVAL_DIST: string;
export declare const HELPER_INPUTS: readonly string[];
export declare const EVAL_METAFILE: string;
export declare function bundleClosure(metafile: unknown, output: string): string[];
export declare function helperClosure(root: string): string[];
export declare const EVAL_INPUTS: readonly string[];
export declare function evalInputDigest(root: string): string;
export declare function builtDigest(root: string): string | null;
export declare const EVAL_GEN: string;
export declare const EVAL_PRUNE_AGE_MS: number;
export declare function pruneGenerations(root: string, current: string, now?: number, ageMs?: number): string[];
/** No lock: immutable generations under EVAL_GEN, EVAL_DIST an atomically swapped symlink. `build` and `now` are test seams. */
export declare function buildEval(
  root: string,
  options?: { force?: boolean; build?: (root: string, outDir: string) => Promise<void>; now?: () => number },
): Promise<{ digest: string; built: boolean }>;
