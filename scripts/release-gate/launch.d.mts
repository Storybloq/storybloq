// Types for scripts/release-gate/launch.mjs, so run.ts and the tests type-check.
export interface SystemTemp {
  readonly alias: string;
  readonly real: string;
}
export interface GateRoot {
  readonly root: string;
  /** The device and inode of `root` when the gate took it over. */
  readonly dev: number;
  readonly ino: number;
  readonly tmpdir: string;
  readonly bytes: number;
  readonly limit: number;
  /** The TMPDIR the gate was started with (null: none). Reported, never used. */
  readonly inherited: string | null;
}
export declare function systemTempDir(): SystemTemp | null;
export declare function clientAncestor(dir: string): string | null;
export declare function launch(o: { entry: string; args?: readonly string[]; cwd?: string; env?: NodeJS.ProcessEnv; system?: SystemTemp | null; limit?: number }): number;
export declare function recordStatus(taken: GateRoot, status: number): number;
export declare function adoptGateRoot(env?: NodeJS.ProcessEnv, system?: SystemTemp | null, limit?: number): GateRoot | { refused: string };
