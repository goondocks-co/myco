import { expect, it } from 'bun:test';
import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'bun:sqlite';
import { exportD1 } from '@myco/server/cloudflare-d1-export.js';
import { buildSnapshotDatabase } from '@myco/server/recovery-snapshot.js';
import { fetchD1Download } from '@myco/server/d1-download.js';

const MAX_METADATA_CHARACTERS = 4096;
const repo = fileURLToPath(new URL('../../', import.meta.url));

async function withServer(rows: number, mode: string, run: (metadata: string) => Promise<void>): Promise<void> {
  const server = Bun.spawn(['node', path.join(repo, 'tests/server/helpers/d1-streaming-server.mjs'), String(rows), mode],
    { env: process.env, stdout: 'pipe', stderr: 'pipe' });
  try {
    const reader = server.stdout.getReader();
    const decoder = new TextDecoder();
    let metadata = '';
    try {
      while (!metadata.includes('\n')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('HTTP fixture ended before its address arrived');
        metadata += decoder.decode(chunk.value, { stream: true });
        if (metadata.length > MAX_METADATA_CHARACTERS) throw new Error('HTTP fixture metadata exceeds its limit');
      }
    } finally { reader.releaseLock(); }
    await run(metadata.slice(0, metadata.indexOf('\n')));
  } finally {
    server.kill();
    await server.exited;
    expect(await new Response(server.stderr).text()).toBe('');
  }
}

it('resumes an interrupted SQL export and imports every row', async () => {
  const rows = 4096;
  await withServer(rows, 'interrupt', async metadata => {
    const { signedUrl, definition, expectedCharacters } = JSON.parse(metadata);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-d1-streaming-'));
    const output = path.join(root, 'export.sql');
    const database = path.join(root, 'snapshot.sqlite');
    let starts = 0;
    const ranges: boolean[] = [];
    try {
      await exportD1({
        accountId: 'fixture', databaseId: 'fixture', tables: ['payloads'], schema: 'fixture', output, recordDir: root,
        login: { current: async () => new Headers(), headers: async () => new Headers(), refused: () => {} },
        sleep: async () => {},
        download: async (url, init) => {
          ranges.push(new Headers(init.headers).has('range'));
          return fetchD1Download(url, init);
        },
        fetch: async (_, init) => {
          if (!JSON.parse(String(init.body)).current_bookmark) starts++;
          return Response.json({ success: true, result: { success: true, status: 'complete', at_bookmark: 'same-export', result: { signed_url: signedUrl } } });
        },
      });
      expect(starts).toBe(1);
      expect(ranges).toEqual([false, true]);
      await buildSnapshotDatabase(database, output, [{ type: 'table', name: 'payloads', sql: definition, storage: 'table' }]);
      using db = new Database(database, { readonly: true });
      expect(db.query('SELECT count(*) AS rows, sum(length(value)) AS characters FROM payloads').get())
        .toEqual({ rows, characters: expectedCharacters });
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
}, 300_000);

it('streams a redirected signed download as raw bytes before decoding it', async () => {
  await withServer(1, 'gzip', async (metadata) => {
    const { signedUrl } = JSON.parse(metadata);
    const response = await fetchD1Download(signedUrl, { headers: { 'accept-encoding': 'identity' } });
    expect(response.headers.get('content-encoding')).toBe('gzip');
    const chunks: Uint8Array[] = [];
    for (;;) {
      const chunk = await response.reader!.read();
      if (chunk.done) break;
      chunks.push(chunk.value);
    }
    const raw = Buffer.concat(chunks);
    expect(raw.length).toBe(Number(response.headers.get('content-length')));
    const text = new TextDecoder().decode(gunzipSync(raw));
    expect(text).toStartWith('CREATE TABLE payloads(value TEXT);');
    expect(text).toContain('INSERT INTO payloads');
    expect(text.length).toBeGreaterThan(Number(response.headers.get('content-length')));
  });
});
