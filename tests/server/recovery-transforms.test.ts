import { Database } from 'bun:sqlite';
import { afterAll, expect, it } from 'bun:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { holdRecoveredSwitch } from '@myco-server-worker/core/embedding/switch-store.js';
import { resetRecoveryLedger } from '@myco-server-worker/core/object-release.js';
import { prepareRecoveredTenant } from '@myco-server-worker/core/recovered-tenant.js';
import { discardRecoveredVectorPages } from '@myco-server-worker/db/embeddings/vector-pages.js';
import { resetEmbeddingIndex } from '@myco-server-worker/db/embeddings/work.js';
import { discardRecoveredCredentials } from '@myco-server-worker/db/settings/recovery-credentials.js';
import { assignRestoreGeneration } from '@myco-server-worker/db/storage/release-queue.js';
import { TABLE_DECLARATIONS } from '@myco-server-worker/db/table-declarations.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { configureSqliteLibrary } from '@myco-server-worker/platform/bun/sqlite-library.js';
import { bootCloudflare, stopCloudflareRuntime } from '../parity/targets/cloudflare.ts';
import { bootSelfhosted } from '../parity/targets/selfhosted.ts';
import { seededDeployment } from '../parity/upgrade-seed/index.ts';
import { seedRecoveryEdges } from '../parity/upgrade-seed/recovery.ts';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';

function tableRows(db: Database, table: string): string[] {
  const identifier = '"' + table.replaceAll('"', '""') + '"';
  return db.query(`SELECT * FROM ${identifier}`).all().map((row) => JSON.stringify(row)).sort();
}

afterAll(stopCloudflareRuntime);

for (const [store, boot] of [['native', bootSelfhosted], ['hosted', bootCloudflare]] as const) {
  it(`recovery transforms on ${store}: prepares the declared tables for replacement and fork`, async () => {
    if (store === 'native') configureSqliteLibrary();
    const target = await boot({ latestSchemaUpgrade: true });
    try {
      using source = new Database(target.bindings.database, { readonly: true });
      const snapshot = join(removeWhenTestsEnd(fs.mkdtempSync(join(tmpdir(), 'myco-recovery-transforms-'))), 'source.sqlite');
      source.query('VACUUM INTO ?').run(snapshot);
      const seed = seededDeployment(target.deploymentId);
      const now = Date.now();
      for (const mode of ['replacement', 'fork'] as const) {
        using copy = Database.deserialize(fs.readFileSync(snapshot));
        seedRecoveryEdges(copy, target.projectId, seed, now);
        copy.run(`INSERT INTO schema_meta(key, value) VALUES ('maintenance_claim', '{"owner":"source"}'), ('recovery_export_start', '{"attempt":"source"}')`);
        const db = sqliteRelationalStore(copy);
        const tables = copy.query<{ name: string }, []>(
          "SELECT name FROM pragma_table_list WHERE schema='main' AND type IN ('table','virtual','shadow') ORDER BY name",
        ).all().map(({ name }) => name);
        const before = tables.map(table => tableRows(copy, table));
        await holdRecoveredSwitch(db, now);
        await discardRecoveredCredentials(db);
        if (store === 'hosted') await resetEmbeddingIndex(db, target.projectId);
        else await discardRecoveredVectorPages(db);
        await prepareRecoveredTenant(db, mode, now);
        await resetRecoveryLedger(db);
        await assignRestoreGeneration(db, crypto.randomUUID());
        const changed = tables.filter((table, i) => JSON.stringify(tableRows(copy, table)) !== JSON.stringify(before[i]));
        const declared = TABLE_DECLARATIONS.filter(({ recovery }) => recovery?.transforms?.some(transform =>
          transform.modes.includes(mode) && (transform.stores?.includes(store) ?? true) && transform.when !== 'rebuildEmbeddings',
        )).map(({ table }) => table).sort();
        expect(changed, mode).toEqual(declared);
        expect(copy.query("SELECT key FROM schema_meta WHERE key IN ('maintenance_claim', 'recovery_export_start')").all(), mode).toEqual([]);
      }
    } finally {
      await target.stop();
    }
  }, 240_000);
}
