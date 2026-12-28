/**
 * The exports and import uploads an earlier server stored: this server keeps their rows and objects, waits for none of
 * them, and offers no way to make more.
 */
import { expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { D1_REWIND_RETENTION_MS } from '@myco-server-worker/constants.js';
import { JOB_IMPLEMENTATIONS } from '@myco-server-worker/core/jobs-run.js';
import { drainObjectReleases, objectReleaseBacklogged } from '@myco-server-worker/core/object-release.js';
import { acquireRecoveryHold, releaseRecoveryHold } from '@myco-server-worker/db/recovery/holds.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { runningImport, storedExport } from './helpers/stored-export.js';

const DAY = 86_400_000;
const NOW = 1000 * 7 * DAY + 5 * DAY + DAY / 2;

it('keeps every stored export and a running import through each job, whatever its old retention settings say', async () => {
  const e = sqliteEnv();
  try {
    for (const leaf of ['backup.retention.keep_daily', 'backup.retention.keep_weekly'])
      e.sqlite.run("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES(?,'1',1,'m')", [leaf]);
    const kept = [];
    for (let day = 0; day < 20; day += 1) kept.push(await storedExport(e.sqlite, e.bucket, `bk_${day}`, { createdAt: NOW - day * DAY }));
    e.sqlite.run("INSERT INTO backup_release_candidates(id,created_at) VALUES('bk_19',1)");
    const upload = await runningImport(e.sqlite, e.bucket);
    const rows = () => ['backups', 'restore_jobs'].map(table => e.sqlite.query(`SELECT * FROM ${table} ORDER BY id`).all());
    const before = rows();
    for (let wake = 0; wake < 3; wake += 1) for (const run of Object.values(JOB_IMPLEMENTATIONS)) await run!(e.serverEnv, NOW + wake, 'active');
    const report = await drainObjectReleases(e.serverEnv, NOW + D1_REWIND_RETENTION_MS);
    expect(await objectReleaseBacklogged(e.serverEnv, NOW + D1_REWIND_RETENTION_MS, report)).toBe(false);
    expect(rows()).toEqual(before);
    expect([...kept.map(row => row.key), upload.key].filter(key => !e.bucket.objects.has(key))).toEqual([]);
  } finally { e.sqlite.close(); }
});

it('gives back the bytes of an export whose publication never finished, after the hosted hold and through a failed delete', async () => {
  const e = sqliteEnv();
  try {
    const key = 'backups/unfinished.jsonl', due = NOW + D1_REWIND_RETENTION_MS;
    await e.bucket.put(key, new Response('unfinished').body!);
    e.sqlite.run('INSERT INTO backup_publications(key,expires_at) VALUES(?,?)', [key, NOW]);
    const hosted = { ...e.serverEnv, releaseRetention: 'd1-time-travel' as const };
    await drainObjectReleases(hosted, NOW - 1, () => NOW);
    expect(e.sqlite.query('SELECT key FROM backup_publications').all()).toEqual([{ key }]);
    await drainObjectReleases(hosted, NOW, () => NOW);
    expect(e.sqlite.query('SELECT key FROM backup_publications').all()).toEqual([]);
    await drainObjectReleases(hosted, due - 1, () => due);
    const remove = e.bucket.delete.bind(e.bucket);
    e.bucket.delete = async () => { throw new Error('bucket unavailable'); };
    expect((await drainObjectReleases(hosted, due, () => due)).unacknowledged).toBe(1);
    expect(await e.bucket.head(key)).not.toBeNull();
    e.bucket.delete = remove;
    await drainObjectReleases(hosted, due + 60 * 60 * 1000, () => due);
    expect(await e.bucket.head(key)).toBeNull();
  } finally { e.sqlite.close(); }
});

it('lets a person remove one stored export by the guide, never while a full backup is open', async () => {
  const e = sqliteEnv();
  try {
    const guide = fs.readFileSync(path.join(import.meta.dir, '../../docs/recovery.md'), 'utf8');
    const [, statements] = guide.match(/--command "(INSERT OR IGNORE INTO object_releases[^"]+)"/)!;
    const removed = await storedExport(e.sqlite, e.bucket, 'bk_secret', { pinned: true }), kept = await storedExport(e.sqlite, e.bucket, 'bk_kept');
    const remove = () => e.sqlite.exec(statements!.replaceAll("'ID'", "'bk_secret'"));
    const rows = () => e.sqlite.query('SELECT id FROM backups ORDER BY id').all();
    await acquireRecoveryHold(e.db, 'open-backup', NOW);
    remove();
    expect([rows(), e.sqlite.query('SELECT physical FROM object_releases').all()]).toEqual([[{ id: 'bk_kept' }, { id: 'bk_secret' }], []]);
    await releaseRecoveryHold(e.db, 'open-backup', NOW, 'closed');
    remove();
    expect(rows()).toEqual([{ id: 'bk_kept' }]);
    await drainObjectReleases(e.serverEnv, Date.now() + D1_REWIND_RETENTION_MS + DAY);
    expect([e.bucket.objects.has(removed.key), e.bucket.objects.has(kept.key)]).toEqual([false, true]);
  } finally { e.sqlite.close(); }
});
