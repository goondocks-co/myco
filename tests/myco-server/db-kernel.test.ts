import { afterEach, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import { read, write, commit, readSet, HEAVY_BATCH_DURATION_MS, HEAVY_BATCH_ROWS_READ } from '@myco-server-worker/db/index.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { type RelationalStore } from '@myco-server-worker/core/adapters.js';
import { schemaSqlite } from './helpers/schema-template.js';

interface Item { id: string; n: number }
const insert = write<[id: string, n: number], Item>({ name: 'kernelTest.insert', sql: 'INSERT INTO items(id,n) VALUES(?,?) RETURNING id,n' });
const rows = read<[], Item>({ name: 'kernelTest.rows', sql: 'SELECT id,n FROM items ORDER BY id' });

const handles: Database[] = [];
/** A store holding one generic table; `schema` puts it beside the current schema. */
function fixture(options: { schema?: boolean } = {}) {
  const sqlite = options.schema === true ? schemaSqlite() : new Database(':memory:');
  handles.push(sqlite);
  sqlite.run('CREATE TABLE items(id TEXT PRIMARY KEY,n INTEGER NOT NULL)');
  sqlite.run("INSERT INTO items VALUES('a',1)");
  return { sqlite, db: sqliteRelationalStore(sqlite) };
}
afterEach(() => { for (const sqlite of handles.splice(0)) sqlite.close(); });

it('logs a heavy batch only, by fixed names and numeric metadata, without SQL, bindings or error text', async () => {
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    const { db } = fixture();
    const reporting = (meta: Record<string, unknown>): RelationalStore => ({
      prepare: text => db.prepare(text),
      batch: async statements => (await db.batch(statements)).map(result => ({ ...result, meta: { ...result.meta, ...meta, unsafe: 'private provider text' } })),
    });
    await commit(reporting({ rows_read: 8, rows_written: 2, duration: 0.5 }), insert.bind('light', 5));
    expect(log).not.toHaveBeenCalled();
    await commit(reporting({ rows_read: HEAVY_BATCH_ROWS_READ, rows_written: 2, duration: 0.5 }), insert.bind('private-binding', 5));
    expect(log.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual([{ kind: 'db_batch', statements: [{ statement: 'kernelTest.insert', meta: { changes: 0, rows_read: HEAVY_BATCH_ROWS_READ, rows_written: 2, duration: 0.5 } }] }]);
    log.mockClear();
    await commit(reporting({ rows_read: 1, duration: HEAVY_BATCH_DURATION_MS }), insert.bind('slow', 5));
    expect(JSON.parse(log.mock.calls[0]![0] as string).statements[0].meta).toEqual({ changes: 0, rows_read: 1, duration: HEAVY_BATCH_DURATION_MS });
    log.mockClear();
    await readSet(db, rows.bind());
    expect(log).not.toHaveBeenCalled();
    await expect(commit(reporting({ rows_read: HEAVY_BATCH_ROWS_READ }), insert.bind('a', 1))).rejects.toThrow();
    expect(log).not.toHaveBeenCalled();
  } finally { log.mockRestore(); }
});
