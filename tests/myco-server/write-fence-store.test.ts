/**
 * The write fence at the store: on both stores, a write commits only while the stamp is this build's and no
 * maintenance claim is held, and a refused batch stores none of its statements. Reads answer throughout.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { commit, read, refused, rows, write } from '@myco-server-worker/db/index.js';
import { fenceWrites, MAINTENANCE_CLAIM_KEY, WRITE_FENCED } from '@myco-server-worker/db/meta/write-fence.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';
import { WriteFencedError } from '@myco-server-worker/telemetry.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';

const insert = write<[id: string]>({ name: 'writeFenceStore.insert', sql: 'INSERT INTO items(id) VALUES(?1)' });
const listed = read<[], { id: string }>({ name: 'writeFenceStore.list', sql: 'SELECT id FROM items ORDER BY id' });
const CLAIM = JSON.stringify({ owner: 'tok_fixture', operation: 'update', claimed_at: 1 });
const native = new Database(':memory:');
const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: 'export default {fetch(){return new Response("ok")}}', compatibilityDate: '2026-08-01', d1Databases: ['DB'] }));
afterAll(async () => { native.close(); await mf.dispose(); });

const sql = (db: RelationalStore, ...statements: string[]) => db.batch(statements.map(text => db.prepare(text)));
const FENCES = [
  ['a database stamped one ahead', `UPDATE schema_meta SET value='${SERVER_SCHEMA_VERSION + 1}' WHERE key='version'`, { reason: 'schema_version', code: true }],
  ['a maintenance claim', `INSERT INTO schema_meta(key,value) VALUES('${MAINTENANCE_CLAIM_KEY}','${CLAIM}')`, { reason: 'maintenance_claim', code: true }],
  ['a database with no schema_meta table', 'DROP TABLE schema_meta', { reason: 'schema_missing', code: false }],
] as const;

describe.each([['native', async () => sqliteRelationalStore(native)], ['D1', async () => await mf.getD1Database('DB') as unknown as RelationalStore]])('the write fence on %s', (_target, open) => {
  let db: RelationalStore;
  beforeEach(async () => {
    db = await open();
    await sql(db, 'DROP TABLE IF EXISTS schema_meta', 'DROP TABLE IF EXISTS items',
      'CREATE TABLE schema_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)', 'CREATE TABLE items(id TEXT PRIMARY KEY)',
      `INSERT INTO schema_meta(key,value) VALUES('version','${SERVER_SCHEMA_VERSION}')`, "INSERT INTO items(id) VALUES('kept')");
  });

  it.each(FENCES)('refuses a whole batch on %s, storing none of it, and still answers reads', async (_name, fence, expected) => {
    await sql(db, fence);
    const error = await commit(fenceWrites(db), insert.bind('one'), insert.bind('two')).then(() => null, (cause: unknown) => cause);
    expect({ fenced: error instanceof WriteFencedError, reason: (error as WriteFencedError).reason, code: refused(error, WRITE_FENCED) })
      .toEqual({ fenced: true, ...expected });
    expect(await rows(fenceWrites(db), listed.bind())).toEqual([{ id: 'kept' }]);
  });
});
