/**
 * The backup surface over the deployed entry: envelopes, auth, and the flow.
 * The engine's own behaviors are proven in `backup.test.ts`; this holds what
 * a caller of the routes actually sees.
 */
import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';
import worker from '@myco-server-worker/index.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwner, asOwnerPost, OWNER_ENV } from './helpers/owner.js';
import { MAX_BACKUP_BYTES } from '@myco-server-worker/core/backup.js';
import { EXPORT_TOO_LARGE_WORDS } from '@goondocks/myco-shared/backup-words';
import { bootstrapOwnership } from '@myco-server-worker/db/identity/ownership.js';

const setup = () => {
  const e = sqliteEnv();
  return { ...e, env: { ...e.env, ...OWNER_ENV } };
};

describe('the backup routes', () => {
  it('refuses an export of an unsupported size, naming the command that backs up a server', async () => {
    const { env, sqlite, bucket, db } = setup();
    sqlite.query('UPDATE projects SET name = ?').run('x'.repeat(2 * 1024 * 1024));
    const response = await worker.fetch(await asOwnerPost(db, '/api/backups', {}), env);
    const answer = await response.json() as { error: string; message: string };
    expect([response.status, answer.error]).toEqual([400, 'export_too_large']);
    expect(answer.message).toStartWith(EXPORT_TOO_LARGE_WORDS);
    expect(bucket.objects.size).toBe(0);
    expect(sqlite.query('SELECT id FROM backups').all()).toEqual([]);
    sqlite.close();
  });

  it('refuses an uploaded multibyte artifact past the byte limit before restore', async () => {
    const { env, sqlite, db } = setup();
    const artifact = '界'.repeat(Math.ceil(MAX_BACKUP_BYTES / 3));
    const res = await worker.fetch(await asOwnerPost(db, '/api/backups/restore-upload', { artifact }), env);
    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 400, body: { error: 'bad_request', reasonCode: 'invalid_request', reason: 'the export is larger than an import accepts' },
    });
    sqlite.close();
  });

  it('refuses an anonymous caller on every route', async () => {
    const { env, db } = setup();
    for (const [method, path] of [['POST', '/api/backups'], ['GET', '/api/backups'], ['POST', '/api/backups/bk_x/restore']] as const) {
      const res = await worker.fetch(new Request(`https://s${path}`, { method, headers: { 'cf-connecting-ip': '1.2.3.4' } }), env);
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
    }
  });

  it('creates, lists verified, previews, pins, and restores through the envelopes', async () => {
    const { env, db } = setup();
    await bootstrapOwnership(db, 'mem_machine_1', 'mem_machine_1', '0', Date.now());
    const created = await worker.fetch(await asOwnerPost(db, '/api/backups', {}), env);
    const createdBody = await created.json() as { backup: { id: string }; retention: { state: string; pruned: number; deferred: number } };
    expect({ status: created.status, retention: createdBody.retention }).toEqual({
      status: 200, retention: { state: 'pruned', pruned: 0, deferred: 0 },
    });
    const id = createdBody.backup.id;

    const listed = await worker.fetch(await asOwner(db, '/api/backups'), env);
    const listedBody = await listed.json() as { backups: Array<{ id: string; verification: { state: string }; pinned: number }>; cursor: string | null };
    expect(listedBody.backups.map((b) => ({ id: b.id, state: b.verification.state }))).toEqual([{ id, state: 'verified' }]);
    expect(listedBody.cursor).toBeNull();

    const preview = await worker.fetch(await asOwnerPost(db, `/api/backups/${id}/restore-preview`, {}), env);
    const previewBody = await preview.json() as { foreignLineage: boolean; header: { counts: Record<string, number> } };
    expect({ status: preview.status, foreign: previewBody.foreignLineage }).toEqual({ status: 200, foreign: false });

    const pinned = await worker.fetch(await asOwnerPost(db, `/api/backups/${id}/pin`, { pinned: true }), env);
    expect({ status: pinned.status, body: await pinned.json() }).toEqual({ status: 200, body: { pinned: true } });

    const restored = await worker.fetch(await asOwnerPost(db, `/api/backups/${id}/restore`, {}), env);
    const restoredBody = await restored.json() as { applied: boolean; tables: Record<string, { inserted: number }> };
    expect({ status: restored.status, applied: restoredBody.applied }).toEqual({ status: 200, applied: true });
    expect(Object.values(restoredBody.tables).every((t) => t.inserted === 0)).toBe(true);
  });

  it('answers 404 for an unknown id and refuses a malformed pin body', async () => {
    const { env, db } = setup();
    const missing = await worker.fetch(await asOwnerPost(db, '/api/backups/bk_ghost/restore-preview', {}), env);
    expect(missing.status).toBe(404);
    const created = await worker.fetch(await asOwnerPost(db, '/api/backups', {}), env);
    const id = ((await created.json()) as { backup: { id: string } }).backup.id;
    const bad = await worker.fetch(await asOwnerPost(db, `/api/backups/${id}/pin`, { pinned: 'yes' }), env);
    expect(bad.status).toBe(400);
  });

  it('serves the artifact for download, and restores an uploaded artifact through the same gates', async () => {
    const { env, db } = setup();
    await bootstrapOwnership(db, 'mem_machine_1', 'mem_machine_1', '0', Date.now());
    const created = await worker.fetch(await asOwnerPost(db, '/api/backups', {}), env);
    const id = ((await created.json()) as { backup: { id: string } }).backup.id;

    const artifact = await worker.fetch(await asOwner(db, `/api/backups/${id}/artifact`), env);
    const text = await artifact.text();
    expect({ status: artifact.status, jsonl: artifact.headers.get('content-type') }).toEqual({ status: 200, jsonl: 'application/jsonl' });
    expect(text.slice(0, text.indexOf('\n'))).toContain('"format":"myco-backup/1"');

    const other = setup();
    await bootstrapOwnership(other.db, 'mem_machine_1', 'mem_machine_1', '0', Date.now());
    const refused = await worker.fetch(await asOwnerPost(other.db, '/api/backups/restore-upload', { artifact: text }), other.env);
    expect({ status: refused.status, error: ((await refused.json()) as { error: string }).error }).toEqual({ status: 409, error: 'foreign_lineage' });

    const adopted = await worker.fetch(await asOwnerPost(other.db, '/api/backups/restore-upload', { artifact: text, allowForeignLineage: true }), other.env);
    expect({ status: adopted.status, applied: ((await adopted.json()) as { applied: boolean }).applied }).toEqual({ status: 200, applied: true });

    const garbage = await worker.fetch(await asOwnerPost(other.db, '/api/backups/restore-upload', { artifact: 'not a backup' }), other.env);
    expect(garbage.status).toBe(400);
  });

  it('answers 409 artifact_integrity on preview, restore and download for a stored artifact changed after creation, and serves its exact bytes once intact', async () => {
    const { env, bucket, sqlite, db } = setup();
    const created = await worker.fetch(await asOwnerPost(db, '/api/backups', {}), env);
    const backup = ((await created.json()) as { backup: { id: string; key: string; sha256: string } }).backup;
    const original = bucket.objects.get(backup.key)!;
    const changed = original.bytes.slice();
    changed[changed.indexOf(0x7b) + 1] ^= 0x20;
    bucket.objects.set(backup.key, { ...original, bytes: changed });

    const message = `the stored backup artifact ${backup.id} does not match the SHA-256 digest recorded when it was created; it was not previewed, restored or downloaded`;
    for (const request of [
      await asOwnerPost(db, `/api/backups/${backup.id}/restore-preview`, {}),
      await asOwnerPost(db, `/api/backups/${backup.id}/restore`, {}),
      await asOwner(db, `/api/backups/${backup.id}/artifact`),
    ]) {
      const res = await worker.fetch(request, env);
      expect({ path: new URL(request.url).pathname, status: res.status, body: await res.json() })
        .toEqual({ path: new URL(request.url).pathname, status: 409, body: { error: 'artifact_integrity', message } });
    }
    expect(sqlite.query('SELECT id, sha256 FROM backups').all()).toEqual([{ id: backup.id, sha256: backup.sha256 }]);

    bucket.objects.set(backup.key, original);
    const artifact = await worker.fetch(await asOwner(db, `/api/backups/${backup.id}/artifact`), env);
    const bytes = new Uint8Array(await artifact.arrayBuffer());
    expect({ status: artifact.status, sha256: createHash('sha256').update(bytes).digest('hex') }).toEqual({ status: 200, sha256: backup.sha256 });
  });

  it('admits an upload past the default owner body bound, refusing it only by what it is', async () => {
    const { env, db } = setup();
    const oversized = 'x'.repeat(400 * 1024);
    const res = await worker.fetch(await asOwnerPost(db, '/api/backups/restore-upload', { artifact: oversized }), env);
    expect({ status: res.status, reason: ((await res.json()) as { reason: string }).reason }).toEqual({ status: 400, reason: 'the file is not an export this server can read' });
  });
});
