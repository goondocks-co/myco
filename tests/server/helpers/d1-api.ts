import type { Database } from 'bun:sqlite';
import type { CloudflareFetch } from '@myco/server/cloudflare.js';

/** The D1 query API as the operator reaches it: a batch is one transaction unless `keepsFirst`. */
export function d1Api(db: () => Database) {
  const faults = { keepsFirst: false, failAt: Infinity, loseAt: Infinity };
  let batches = 0;
  const fetch: CloudflareFetch = async (_url, init) => {
    const body = JSON.parse(String(init.body)) as { batch?: { sql: string; params: (string | number | null)[] }[]; sql: string; params?: (string | number | null)[] };
    const queries = body.batch ?? [{ sql: body.sql, params: body.params ?? [] }], at = ++batches;
    if (at === faults.failAt) return Response.json({ success: false, errors: [{ code: 1, message: 'the machine stopped' }] }, { status: 400 });
    const all = () => queries.map(({ sql, params }) => ({ success: true, results: db().query(sql).all(...params), meta: { changes: 0 } }));
    try {
      const result = faults.keepsFirst ? all() : db().transaction(all)();
      if (at === faults.loseAt) return Response.json({ success: false, errors: [{ code: 7500, message: 'upstream timed out' }] }, { status: 503 });
      return Response.json({ success: true, result });
    } catch (error) { return Response.json({ success: false, errors: [{ code: 7500, message: String(error) }] }, { status: 400 }); }
  };
  const operator = { fetch, sleep: async () => {}, login: { headers: async () => new Headers(), current: async () => new Headers(), refused: () => {} } };
  return { faults, operator, sent: () => batches };
}
