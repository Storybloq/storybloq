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
export declare const EVAL_PRUNE_HINT_AT: number;
export declare function pruneHint(n: number): string;
export declare function listGenerations(root: string): string[];
/** Explicit only: removes every generation except the link's current target; nothing without a valid link. */
export declare function pruneGenerations(root: string): string[];
/** A bundle entry's real path, resolved through .eval-dist once (the link path if it does not resolve). */
export declare function evalEntryPath(root: string, file: string): string;
/** The refusal buildEval throws when .eval-dist is a real directory from an older checkout. */
export declare function legacyDistMessage(root: string): string;
/** No lock: immutable generations beside .eval-dist, an atomically swapped symlink. `build` is a test seam. */
export declare function buildEval(
  root: string,
  options?: { force?: boolean; build?: (root: string, outDir: string) => Promise<void> },
): Promise<{ digest: string; built: boolean; generations: number }>;
