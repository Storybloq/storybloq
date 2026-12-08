export interface ListedTest {
  readonly file: string;
  readonly name: string;
}
export interface DuplicateTestName {
  readonly file: string;
  readonly name: string;
  readonly count: number;
}
export function findDuplicateTestNames(entries: readonly ListedTest[]): DuplicateTestName[];
export function sealedListEnv(root: string, base?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function main(files: string[]): number;
