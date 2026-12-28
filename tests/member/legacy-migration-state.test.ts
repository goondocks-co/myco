import { afterEach, beforeEach, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { legacyMigrationState, type CutoverState } from '@myco/member/legacy-migration.js';
import { isMemberHome } from '@myco/member/home-role.js';
import { legacyVaultStamp } from '@myco/member/legacy-sources.js';
import { deploymentKeyFor } from '@myco/member/registry.js';
import { readVaultContent } from '@myco/member/legacy-backup.js';
import { withLegacyBinaryTraps } from '../helpers/legacy-migration-fixture.js';

let root: string;
let home: string;
let userHome: string;
let previousHome: string | undefined;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-legacy-migration-state-'));
  home = path.join(root, 'member-home');
  userHome = path.join(root, 'operator');
  previousHome = process.env.HOME;
  process.env.HOME = userHome;
  fs.mkdirSync(path.join(home, 'member', 'deployments'), { recursive: true });
  fs.writeFileSync(path.join(home, 'member', 'deployments', 'fixture.json'), '{}', { mode: 0o600 });
});
afterEach(() => {
  if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  fs.rmSync(root, { recursive: true, force: true });
});

function vault(mycoHome = home, grove = 'one'): string {
  const file = path.join(mycoHome, 'groves', grove, 'myco.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  try { db.run("CREATE TABLE sessions (body TEXT, project_id TEXT DEFAULT 'proj_1')"); db.run("INSERT INTO sessions (body) VALUES ('retained')"); } finally { db.close(); }
  return file;
}

function backup(file: string, metadata = false, recordHome = home): void {
  const stat = fs.statSync(file);
  const evidence = metadata ? { size: stat.size, mtimeMs: stat.mtimeMs } : { digest: readVaultContent(file).digest };
  const record = path.join(recordHome, 'member', 'cutover.json');
  fs.mkdirSync(path.dirname(record), { recursive: true });
  fs.writeFileSync(record, JSON.stringify({ backups: { [file]: evidence } }), { mode: 0o600 });
}

it('requires destination receipts for a backup-only record even when its content digest matches', () => {
  const file = vault();
  expect(legacyMigrationState(home).state).toBe('unmoved');
  backup(file);
  expect(legacyMigrationState(home).state).toBe('needs-destination');
  const db = new Database(file);
  try { db.run("INSERT INTO sessions (body) VALUES ('new capture')"); } finally { db.close(); }
  expect(legacyMigrationState(home).state).toBe('needs-destination');
});

it.skipIf(process.platform === 'win32')('never executes a managed or PATH binary while observing legacy migration', async () => {
  vault();
  await withLegacyBinaryTraps(home, userHome, async (marker) => {
    expect(legacyMigrationState(home).state).toBe('unmoved');
    expect(fs.existsSync(marker)).toBe(false);
  });
});

function receipts(file: string, change: (state: CutoverState) => void = () => {}): CutoverState {
  const stamp = legacyVaultStamp(file);
  const state: CutoverState = {
    version: 2, backups: {}, handover: { at: 1, legacyHomes: [home], agents: [] },
    migrations: { [file]: { ...stamp, digest: readVaultContent(file).digest, projects: {
      proj_1: { destination: { serverUrl: 'https://work.invalid', key: deploymentKeyFor('https://work.invalid') }, vault: { state: 'complete', at: 1 }, transcripts: { state: 'complete', at: 1 } },
    } } },
  };
  change(state);
  fs.writeFileSync(path.join(home, 'member', 'cutover.json'), JSON.stringify(state), { mode: 0o600 });
  return state;
}

function stateIs(state: ReturnType<typeof legacyMigrationState>['state']): void {
  expect(isMemberHome(home)).toBe(true);
  expect(legacyMigrationState(home).state).toBe(state);
}

it('reports unfinished migration instead of changed before any history was imported', () => {
  const file = vault();
  receipts(file, state => {
    const project = state.migrations![file].projects.proj_1;
    delete project.vault;
    delete project.transcripts;
  });
  const db = new Database(file);
  try { db.run("INSERT INTO sessions (body) VALUES ('final capture before stop')"); } finally { db.close(); }
  stateIs('partial');
});

it('reports changed after capture resumes, including WAL-only writes', () => {
  const file = vault(); receipts(file); stateIs('moved');
  const db = new Database(file);
  try {
    db.run('PRAGMA journal_mode=WAL');
    db.run("INSERT INTO sessions (body) VALUES ('later')");
    stateIs('changed');
    expect(legacyMigrationState(home)).toMatchObject({ warning: expect.stringContaining('myco setup --cutover') });
  } finally { db.close(); }
});
