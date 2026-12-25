export interface CollectedTest {
  readonly file: string;
  /** The describe titles, outermost first, and the test title. */
  readonly titles: readonly string[];
  readonly skipped: boolean;
}
export interface DuplicateTestName {
  readonly file: string;
  readonly name: string;
  readonly count: number;
}
export function findDuplicateTestNames(tests: readonly CollectedTest[]): DuplicateTestName[];
export function listingProblems(expected: readonly string[], listing: unknown): string[];
export function sealedListEnv(root: string, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function main(args: string[]): number;
