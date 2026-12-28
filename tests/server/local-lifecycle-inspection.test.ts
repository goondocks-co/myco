import { describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { NESTED_BUN_TEST_TIMEOUT_ARGS, sandboxChildEnv } from '../../scripts/test-environment.ts';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { createLocalDeployment, DEFAULT_LOCAL_RECORD, peekLocalPaths, readLocalSecrets, writeLocalRecord } from '@myco/server/local.js';
import { inspectLocal, prepareLocal } from '@myco/server/local-lifecycle.js';
import { fixture, native, plan, tree, installLocalLifecycle } from './fixtures/local-lifecycle.js';
installLocalLifecycle();
const INTERRUPTION_TIMEOUT_MS = 90_000;
const CHILD_CHECKPOINT_TIMEOUT_MS = 60_000;

describe('read-only native inspection', () => {
  it('does not create a home, locks, or migrate old target paths', async () => {
    const f = fixture(false);
    const before = tree(f.root);
    expect((await inspectLocal(f.home, f.deps)).creation).toBe('absent');
    expect(tree(f.root)).toEqual(before);
    fs.mkdirSync(path.join(f.home, 'server'), { recursive: true });
    fs.writeFileSync(path.join(f.home, 'server', 'cloudflare.json'), '{}');
    const legacy = tree(f.root);
    expect((await inspectLocal(f.home, f.deps)).creation).toBe('absent');
    expect(tree(f.root)).toEqual(legacy);
  });
  it('refuses a record whose database is absent', async () => {
    const f = fixture(false);
    writeLocalRecord(DEFAULT_LOCAL_RECORD, f.paths);
    const before = tree(f.root);
    expect((await inspectLocal(f.home, f.deps)).creation).toEqual({ unavailable: 'database missing for an existing volume; restore myco.sqlite' });
    await expect(prepareLocal(f.home, plan, f.deps)).rejects.toThrow('database missing');
    expect(() => createLocalDeployment(DEFAULT_LOCAL_RECORD, native, f.paths)).toThrow('database missing');
    expect(tree(f.root)).toEqual(before);
  });
  it('reports a busy database as unavailable and does not repair it', async () => {
    const f = fixture();
    const sqlite = new Database(f.paths.databasePath);
    sqlite.exec('BEGIN EXCLUSIVE');
    try { expect((await inspectLocal(f.home, f.deps)).creation).toEqual({ unavailable: 'busy' }); }
    finally { sqlite.exec('ROLLBACK'); sqlite.close(); }
  });
  it('can omit all network calls for file-only observation', async () => {
    const f = fixture();
    expect((await inspectLocal(f.home, { ...f.deps, checkRemote: false,
      fetchImpl: Object.assign(async () => { throw new Error('network forbidden'); }, { preconnect: () => {} }) })).creation).toBe('complete');
  });
});

describe('sentinel-last resumable create', () => {
  for (const step of ['secrets', 'serve']) it(`SIGKILL after ${step} is detected and resumable`, async () => {
    const f = fixture(false);
    const repo = fileURLToPath(new URL('../../', import.meta.url));
    const childRoot = path.join(f.root, 'child');
    fs.mkdirSync(childRoot);
    const env = sandboxChildEnv(childRoot, { MYCO_TEST_RUN_ROOT: process.env.MYCO_TEST_RUN_ROOT,
      MYCO_CREATE_STOP_AFTER: step });
    const child = spawn(process.execPath, ['test', ...NESTED_BUN_TEST_TIMEOUT_ARGS, '--preload', path.join(repo, 'tests/setup/sandbox-preload.ts'),
      '--tsconfig-override', path.join(repo, 'tsconfig.json'), path.join(repo, 'tests/setup/fixtures/native_create_interruption_test.ts')],
    { env, cwd: childRoot, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stderr?.on('data', chunk => { output += chunk; });
    const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
    const marker = path.join(childRoot, 'reached');
    try {
      const deadline = Date.now() + CHILD_CHECKPOINT_TIMEOUT_MS;
      while (!fs.existsSync(marker) && Date.now() < deadline && child.exitCode === null) await Bun.sleep(20);
      expect({ reached: fs.existsSync(marker), output }).toEqual({ reached: true, output: expect.any(String) });
    } finally { if (child.exitCode === null) child.kill('SIGKILL'); await exited; }
    const childHome = fs.readFileSync(marker, 'utf8');
    const childPaths = peekLocalPaths(childHome);
    const state = await inspectLocal(childHome, f.deps);
    if (step === 'record' || step === 'serve') expect(state.creation).toBe('complete');
    if (step === 'serve') expect(state.serving.mode).toBe('stopped');
    else if (step !== 'record') {
      expect(fs.existsSync(childPaths.recordFile)).toBe(false);
      expect(state.creation).toMatchObject({ incomplete: expect.arrayContaining(['record']) });
    }
    const secrets = readLocalSecrets(childPaths);
    const resumed = createLocalDeployment(DEFAULT_LOCAL_RECORD, native, childPaths);
    if (step === 'record') expect(resumed).toEqual({ generated: [], applied: 0 });
    expect((await inspectLocal(childHome, f.deps)).creation).toBe('complete');
    for (const [key, value] of Object.entries(secrets)) expect(readLocalSecrets(childPaths)[key as keyof typeof secrets]).toBe(value);
  }, INTERRUPTION_TIMEOUT_MS);

});

