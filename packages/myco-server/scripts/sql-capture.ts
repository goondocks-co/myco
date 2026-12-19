import type { RelationalStore } from '../src/core/adapters.ts';

const literal = (v: unknown): string =>
  v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : `'${String(v).replace(/'/g, "''")}'`;

/** A `RelationalStore` that executes nothing and renders each bound statement as literal SQL for `wrangler d1 execute`. */
export function sqlCapture(): { db: RelationalStore; statements: string[] } {
  const statements: string[] = [];
  const db: RelationalStore = {
    prepare: (text: string) => ({
      bind: (...values: unknown[]) => ({
        run: async () => { let last = 0; statements.push(text.replace(/\?(\d+)?/g, (_, slot: string | undefined) => { const at = slot === undefined ? last + 1 : Number(slot); last = Math.max(last, at); return literal(values[at - 1]); })); return { results: [], meta: { changes: 1 } }; },
        first: async () => null,
        all: async () => ({ results: [] }),
        bind: () => { throw new Error('rebind unsupported'); },
      }),
      run: async () => ({ results: [], meta: { changes: 1 } }),
      first: async () => null,
      all: async () => ({ results: [] }),
    }),
    batch: async () => { throw new Error('batch unsupported'); },
  };
  return { db, statements };
}

/** Statements that fail the applied SQL under the name `refusal` unless `table` holds the row `id`: a mint its own conditions refused inserts none and says nothing. */
export const mintedGuard = (refusal: string, table: string, id: string): string[] => [
  `CREATE TABLE IF NOT EXISTS ${refusal} (ok INTEGER NOT NULL CONSTRAINT ${refusal} CHECK (ok = 1))`,
  `INSERT INTO ${refusal} (ok) SELECT CASE WHEN EXISTS (SELECT 1 FROM ${table} WHERE id = '${id}') THEN 1 ELSE 0 END`,
  `DROP TABLE ${refusal}`,
];
