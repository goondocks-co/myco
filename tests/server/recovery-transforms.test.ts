import { Database } from 'bun:sqlite';
import { afterAll, expect, it } from 'bun:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TABLE_DECLARATIONS } from '@myco-server-worker/db/table-declarations.js';
import { withPrivateRecoveryCopy } from '@myco-server-worker/platform/bun/private-recovery-copy.js';
import { prepareRecoveredDeployment } from '@myco-server-worker/platform/bun/recovered-deployment.js';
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
      for (const mode of ['replacement', 'fork'] as const) await withPrivateRecoveryCopy(snapshot, async file => {
        using copy = new Database(file);
        seedRecoveryEdges(copy, target.projectId, seed, Date.now());
        copy.run(`INSERT INTO schema_meta(key, value) VALUES ('maintenance_claim', '{"owner":"source"}'), ('recovery_export_start', '{"attempt":"source"}')`);
      }, async recovered => {
        using copy = new Database(recovered.databasePath);
        const tables = copy.query<{ name: string }, []>(
          "SELECT name FROM pragma_table_list WHERE schema='main' AND type IN ('table','virtual','shadow') ORDER BY name",
        ).all().map(({ name }) => name);
        const before = tables.map(table => tableRows(copy, table));
        const side = store === 'native' ? 'local' : 'cloudflare';
        const { rebuildEmbeddings } = await prepareRecoveredDeployment(recovered, { tenantMode: mode, source: side, destination: side, credentials: 'discard' });
        const changed = tables.filter((table, i) => JSON.stringify(tableRows(copy, table)) !== JSON.stringify(before[i]));
        const declared = TABLE_DECLARATIONS.filter(({ recovery }) => recovery?.transforms?.some(transform =>
          transform.modes.includes(mode) && (transform.stores?.includes(store) ?? true) && (transform.when !== 'rebuildEmbeddings' || rebuildEmbeddings),
        )).map(({ table }) => table).sort();
        expect(changed, mode).toEqual(declared);
        for (const table of ['server_operator', 'server_operator_changes', 'server_update_requests'])
          expect(tableRows(copy, table), mode).toEqual([]);
        expect(copy.query("SELECT key FROM schema_meta WHERE key IN ('maintenance_claim', 'recovery_export_start')").all(), mode).toEqual([]);
      });
    } finally {
      await target.stop();
    }
  }, 240_000);
}
