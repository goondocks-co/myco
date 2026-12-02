import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import type { RoundTripCaseName } from '@myco-server-worker/db/table-declaration.js';

export interface RoundTripCase {
  tables: readonly string[];
  seed(env: ServerEnv): Promise<void>;
  view(env: ServerEnv, now: number): Promise<unknown>;
  /** Expected differences keyed by table, with destination allocation normalized by the view. */
  expected: Readonly<Record<string, readonly string[]>>;
}

export const ROUND_TRIP_CASES = {} satisfies Record<RoundTripCaseName, RoundTripCase>;
type NoExtraCases<T extends never> = T;
export type UnnamedRoundTripCases = NoExtraCases<Exclude<keyof typeof ROUND_TRIP_CASES, RoundTripCaseName>>;
