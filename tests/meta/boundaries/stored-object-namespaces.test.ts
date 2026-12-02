import { Database } from 'bun:sqlite';
import { expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { memoryBlobStore } from '../../myco-server/helpers/fixtures.js';

it('refuses deployment object writes outside the declared namespaces on both storage adapters', async () => {
  const sqlite = new Database(':memory:');
  const blobDir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-writer-namespaces-'));
  try {
    const limit = { limit: async () => ({ success: true }) };
    const native = serverEnvFromBunConfig({ sqlite, blobDir });
    const hosted = serverEnvFromBindings({ MYCO_DB: sqliteRelationalStore(sqlite), BUCKET: memoryBlobStore(), SOURCE_LIMIT: limit, TOKEN_LIMIT: limit });
    for (const { blobs } of [native, hosted]) {
      const body = () => new Response('fixture bytes').body;
      const key = 'unregistered/fixture';
      await expect(blobs.put(key, body())).rejects.toThrow('declare it in core/recovery-objects.ts');
      expect(await blobs.head(key)).toBeNull();
      expect((await blobs.put('restores/rs_fixture.jsonl', body())).size).toBe(13);
    }
  } finally { sqlite.close(); fs.rmSync(blobDir, { recursive: true, force: true }); }
});
