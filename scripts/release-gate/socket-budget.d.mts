// Types for scripts/release-gate/socket-budget.mjs, so the tests that import it type-check.
export interface SocketPath {
  readonly file: string;
  readonly dir: string;
  readonly tsx: boolean;
  readonly real: boolean;
}
export declare const SOCKET_PATH_LIMIT: number;
export declare const WIDEST_PID: string;
export declare const SOCKET_PATHS: readonly SocketPath[];
export declare function socketSuffix(entry: SocketPath, uid: number, pid?: string): string;
export declare function tmpdirLimit(o: { uid: number; alias: string; real: string }): number;
