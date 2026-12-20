/**
 * The operator reaches D1 under its own login. A batch is one API request. `d1OperatorStore` takes batches of reads
 * alone, and its writes are single statements carrying their own admission guards; `d1OperatorWriteStore` sends a batch
 * of writes as one, for an operation that proves such a batch lands whole before it relies on it.
 */
import type { PreparedStatement, RelationalStore, RunResult } from '@goondocks/myco-server/contract';
import { queryD1Answer, queryD1ReadBatch, queryD1WriteBatch, readsOnly, type D1QueryContext, type D1ReadQuery } from './cloudflare-d1-export.js';

/** The operator's store over the Deployment's D1, reached with `context`'s login. */
export const d1OperatorStore = (context: D1QueryContext): RelationalStore => operatorStore(context, queryD1ReadBatch);

/**
 * The same store, whose batches may also write. A batch whose answer was lost is sent again, so each one that writes
 * must carry an assertion that refuses it once it has landed.
 */
export const d1OperatorWriteStore = (context: D1QueryContext): RelationalStore =>
  operatorStore(context, (to, batch) => (readsOnly(batch) ? queryD1ReadBatch : queryD1WriteBatch)(to, batch));

function operatorStore(context: D1QueryContext, send: typeof queryD1ReadBatch): RelationalStore {
  const queries = new WeakMap<PreparedStatement, D1ReadQuery>();
  const statement = (sql: string, params: readonly unknown[]): PreparedStatement => {
    const prepared: PreparedStatement = {
      bind: (...values: unknown[]) => statement(sql, values),
      first: async <T,>() => ((await queryD1Answer(context, sql, params)).results[0] as T | undefined) ?? null,
      all: async <T,>() => ({ results: (await queryD1Answer(context, sql, params)).results as T[] }),
      run: async () => {
        const answer = await queryD1Answer(context, sql, params);
        const result: RunResult = { results: answer.results, meta: { changes: answer.changes } };
        return result;
      },
    };
    queries.set(prepared, { sql, params });
    return prepared;
  };
  return {
    prepare: (sql: string) => statement(sql, []),
    batch: async statements => {
      const batch = statements.map(statement => {
        const query = queries.get(statement);
        if (query === undefined) throw new Error('the operator store requires statements prepared by this store');
        return query;
      });
      return (await send(context, batch)).map(answer => ({ results: answer.results, meta: { changes: answer.changes } }));
    },
  };
}
