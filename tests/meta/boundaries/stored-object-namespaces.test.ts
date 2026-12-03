import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { blobObjectKey } from '@myco-server-worker/core/blob-objects.js';
import { vectorPageKey } from '@myco-server-worker/core/embedding/vector-pages.js';
import { memoryBlobStore } from '../../myco-server/helpers/fixtures.js';

it('admits project content and declared object families on both storage adapters', async () => {
  const sqlite = new Database(':memory:');
  const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-writer-namespaces-'));
  try {
    const limit = { limit: async () => ({ success: true }) };
    const native = serverEnvFromBunConfig({ sqlite, blobDir });
    const hosted = serverEnvFromBindings({ MYCO_DB: sqliteRelationalStore(sqlite), BUCKET: memoryBlobStore(), SOURCE_LIMIT: limit, TOKEN_LIMIT: limit });
    const digest = '1'.repeat(64);
    const generation = '11111111-1111-4111-8111-111111111111';
    const project = `p.0_-${'a'.repeat(59)}`;
    const keys = [
      'project/content',
      'project/sidecars/content',
      blobObjectKey(project, digest, generation),
      blobObjectKey(project, digest, null),
      'backups/lineage__1__bk_fixture.jsonl',
      'restores/rs_fixture.jsonl',
      `exports/legacy-worker-contacts/${digest}.json`,
      vectorPageKey(project),
      ...['backups', 'restores', 'exports', 'vector-pages'].map(id => blobObjectKey(id, digest, generation)),
    ];
    for (const { blobs } of [native, hosted]) {
      const body = () => new Response('fixture bytes').body;
      await Promise.all(keys.map(async key => expect((await blobs.put(key, body())).size).toBe(13)));
      const undeclared = 'unregistered!/fixture';
      await expect(blobs.put(undeclared, body())).rejects.toThrow('declare it in core/recovery-objects.ts');
      expect(await blobs.head(undeclared)).toBeNull();
    }
  } finally { sqlite.close(); fs.rmSync(blobDir, { recursive: true, force: true }); }
});
