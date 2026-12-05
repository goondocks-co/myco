export const PARITY_TEST: string;
export const SERVER_GATES_TEST: string;
export function isTestFile(file: string): boolean;
export function affectedTests(input: { root: string; files: string[]; changed: string[] }): Array<{ file: string; tier: number }>;
