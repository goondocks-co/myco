import { expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Database } from 'bun:sqlite';
import { resolveLocalPaths, writeLocalRecord } from '@myco/server/local.js';
import { sqliteEnv } from '../myco-server/helpers/fixtures.js';

/**
 * Everything the source volume holds except its recovery-hold ledger, which a backup writes to by design: it holds
 * every object its snapshot names until the artifact completes.
 */
const sourceBesideItsHolds = (databasePath: string) => {
  const sqlite = new Database(databasePath, { readonly: true });
  try {
    const tables = (sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name <> 'recovery_holds' ORDER BY name").all() as Array<{ name: string }>);
    return tables.map(({ name }) => [name, sqlite.query(`SELECT * FROM "${name}"`).all()] as const);
  } finally { sqlite.close(); }
};
const holdRows = (databasePath: string) => {
  const sqlite = new Database(databasePath, { readonly: true });
  try { return sqlite.query('SELECT holder, release_reason, released_by FROM recovery_holds').all(); } finally { sqlite.close(); }
};

async function invokeServer(root: string, args: string[]) {
  const repo = fileURLToPath(new URL('../../', import.meta.url));
  const child = Bun.spawn([process.execPath, '--no-env-file', '--tsconfig-override', path.join(repo, 'tsconfig.json'), '-e',
    `import {run} from ${JSON.stringify(path.join(repo, 'packages/myco/src/cli/server.ts'))}; await run(${JSON.stringify(args)});`], {
    cwd: root, env: { ...process.env, MYCO_HOME: path.join(root, 'home'), MYCO_TRAMPOLINED: '1', PATH: root },
    stdout: 'pipe', stderr: 'pipe',
  });
  const timeout = setTimeout(() => { child.kill(); }, 60_000);
  try {
    const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code, text: stdout + stderr };
  } finally { clearTimeout(timeout); child.kill(); }
}

it('routes backup and restore flags to the selected retained target without invoking Compose', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-backup-cli-'));
  const paths = resolveLocalPaths(path.join(root, 'home'));
  const fixture = sqliteEnv();
  writeLocalRecord({ port: 8787, sourceFrom: 'socket' }, paths);
  fixture.sqlite.query('VACUUM INTO ?').run(paths.databasePath);
  const original = sourceBesideItsHolds(paths.databasePath);
  const invoke = (args: string[]) => invokeServer(root, args);
  try {
    const destination = path.join(root, 'backup');
    const local = await invoke(['backup', '--target', 'local', '--to', destination]);
    expect(local.code).toBe(0);
    expect(local.text).toContain('Verified data artifact');
    expect(JSON.parse(fs.readFileSync(path.join(destination, 'recovery.json'), 'utf8')).status).toBe('complete');
    const cloud = await invoke(['backup', '--target', 'cloudflare', '--account-id', 'fixture-account', '--to', path.join(root, 'cloud')]);
    expect(cloud.code).toBe(1);
    expect(cloud.text).toContain('No Cloudflare Deployment record');
    const restore = await invoke(['restore', '--target', 'local', '--from', destination, '--yes']);
    expect(restore.code).toBe(1);
    expect(restore.text).toContain('native recovery needs --secrets-from');
    const unacknowledged = await invoke(['restore', '--target', 'local', '--from', destination, '--secrets-from', paths.secretsFile, '--yes']);
    expect(unacknowledged.code).toBe(1);
    expect(unacknowledged.text).toContain('--source-retired');
    const existing = await invoke(['restore', '--target', 'local', '--from', destination, '--secrets-from', paths.secretsFile, '--source-retired', '--yes']);
    expect(existing.code).toBe(1);
    expect(existing.text).toContain('fresh local Deployment directory');
    const bare = await invoke(['backup', '--target', 'local', '--to']);
    expect(bare.code).toBe(1);
    expect(bare.text).toContain('backup needs --to <dir>');
    expect(fs.existsSync(path.join(root, 'true'))).toBe(false);
    expect(sourceBesideItsHolds(paths.databasePath)).toEqual(original);
    // The one thing a backup writes to its source: the hold it took, released once its artifact completed.
    expect(holdRows(paths.databasePath)).toEqual([{ holder: 'operator', release_reason: 'complete', released_by: 'operator' }]);
  } finally { fixture.sqlite.close(); fs.rmSync(root, { recursive: true, force: true }); }
}, 90_000);
