import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mintId, promptEvent } from '@myco/member/envelope.js';
import { writeRegistryEntry, type RegistryEntry } from '@myco/member/registry.js';
import { migrateLegacySpool, LEGACY_MIGRATION_FILE, listLegacySpools } from '@myco/member/spool-migration.js';
import { legacySpoolDir, LEGACY_SPOOL_RETIRE_GRACE_MS, listRetiredLegacySpoolDirs } from '@myco/member/spool-migration-pin.js';
import { readSessionState, updateSessionState } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/capture-observations.js';
import { unboundedBudget } from '@myco/member/budget.js';
import { ServerClient } from '@myco/member/transport.js';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';
import { REFUSED_LOG_MAX_BYTES } from '@myco/member/constants.js';
import { CaptureLossLedger } from '@myco/member/capture-loss.js';
import { memberRig } from './helpers/server.js';

const projectId = 'proj_1647';
const routeA = { serverUrl: 'https://alpha.example', projectId };
const routeB = { serverUrl: 'https://beta.example', projectId };
const envNames = ['HOME', 'MYCO_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'PATH'] as const;
let saved: Record<string, string | undefined>;
let scratch: string;
let mycoHome: string;

beforeEach(() => {
  saved = Object.fromEntries(envNames.map((name) => [name, process.env[name]]));
  scratch = removeWhenTestsEnd(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-spool-migration-')));
  mycoHome = path.join(scratch, 'myco');
  for (const name of ['HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'] as const) {
    process.env[name] = path.join(scratch, name.toLowerCase());
    fs.mkdirSync(process.env[name]!, { recursive: true });
  }
  process.env.MYCO_HOME = mycoHome;
  process.env.PATH = '/usr/bin:/bin';
});

afterEach(() => {
  for (const name of envNames) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

function binding(serverUrl: string, root = path.join(scratch, 'repo')): RegistryEntry {
  return { version: 2, root, projectId, serverUrl, token: 'scratch-token', machineId: 'scratch-machine', joinedAt: 1, updatedAt: 1 };
}

function legacy(): MemberSpool {
  return new MemberSpool(null, { dir: legacySpoolDir(projectId, mycoHome), mycoHome });
}

function appendPrompt(spool: MemberSpool, sessionId: string, text: string): string {
  const event = promptEvent({ agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: 'test' }, { promptId: mintId(), text });
  spool.captureAs({}).append(sessionId, event);
  return event.envelope.eventId;
}

describe('legacy member spool migration', () => {
  it('holds capture when the Project has no unique Deployment binding', () => {
    const source = legacy();
    appendPrompt(source, 'session-one', 'held');
    expect(migrateLegacySpool(routeA, mycoHome)).toMatchObject({ status: 'held', reason: 'Legacy spool has no unique Deployment binding' });
    writeRegistryEntry(binding(routeA.serverUrl), { mycoHome });
    writeRegistryEntry(binding(routeB.serverUrl, path.join(scratch, 'other')), { mycoHome });
    expect(migrateLegacySpool(routeA, mycoHome)).toMatchObject({ status: 'held', reason: 'Legacy spool has no unique Deployment binding' });
    expect(source.readRecords('session-one')).toHaveLength(1);
    expect(listLegacySpools(mycoHome)).toMatchObject([{ projectId, status: 'held', records: 1 }]);
  });

  it('copies the unacknowledged tail, staged bytes, receipts, and a concurrent target record once', () => {
    writeRegistryEntry(binding(routeA.serverUrl), { mycoHome });
    const source = legacy();
    const target = new MemberSpool(routeA, { mycoHome });
    const old = appendPrompt(source, 'session-two', 'already acknowledged');
    const pending = appendPrompt(source, 'session-two', 'x'.repeat(REFUSED_LOG_MAX_BYTES));
    const current = appendPrompt(target, 'session-two', 'current capture');
    updateSessionState(source.dir, 'session-two', (state) => {
      state.highWater = 1;
      state.prompts['old-hash'] = 'old-prompt';
    });
    const original = fs.readFileSync(path.join(source.dir, 'session-two.jsonl'));
    const first = migrateLegacySpool(routeA, mycoHome);
    expect(first).toMatchObject({ status: 'migrated', sessions: 1, records: 1, copied: 1 });
    expect(fs.readFileSync(path.join(source.dir, 'session-two.jsonl'))).toEqual(original);
    const records = target.readRecords('session-two');
    expect(records.map((record) => record?.eventId)).toEqual([current, pending]);
    expect(records.map((record) => record?.eventId)).not.toContain(old);
    expect(records[1]?._blobSource?.path.startsWith(target.blobsDirFor('session-two'))).toBe(true);
    expect(fs.readFileSync(records[1]!._blobSource!.path).byteLength).toBeGreaterThan(0);
    expect(readSessionState(target.dir, 'session-two').prompts['old-hash']).toBe('old-prompt');
    expect(JSON.parse(fs.readFileSync(path.join(target.dir, LEGACY_MIGRATION_FILE), 'utf8')).state).toBe('validated');
    expect(migrateLegacySpool(routeA, mycoHome)).toMatchObject({ status: 'migrated', copied: 0 });
    expect(target.readRecords('session-two').map((record) => record?.eventId)).toEqual([current, pending]);
  });

  it('holds when a copied unacknowledged event disappears from the destination', () => {
    writeRegistryEntry(binding(routeA.serverUrl), { mycoHome });
    const source = legacy();
    appendPrompt(source, 'session-lost', 'pending');
    expect(migrateLegacySpool(routeA, mycoHome).status).toBe('migrated');
    const target = new MemberSpool(routeA, { mycoHome });
    fs.unlinkSync(path.join(target.dir, 'session-lost.jsonl'));
    expect(migrateLegacySpool(routeA, mycoHome)).toMatchObject({ status: 'held', reason: 'Previously copied event lacks delivery evidence: session-lost' });
  });

  it('holds an append between receipt verification and marker publication, then copies it once', () => {
    writeRegistryEntry(binding(routeA.serverUrl), { mycoHome });
    const source = legacy();
    appendPrompt(source, 'validation-race', 'already copied');
    const file = path.join(source.dir, 'validation-race.jsonl');
    const late = promptEvent({ agent: 'claude-code', sessionId: 'validation-race', stage: source.stagerFor('validation-race') }, { promptId: mintId(), text: 'appended during final verification' });
    const read = fs.readFileSync.bind(fs);
    let reads = 0;
    const guard = spyOn(fs, 'readFileSync').mockImplementation(((at: fs.PathOrFileDescriptor, options?: unknown) => {
      const value = read(at, options as never);
      if (String(at) === file && ++reads === 2) fs.appendFileSync(file, JSON.stringify({ ...late.envelope, _memberProtocol: 1 }) + '\n');
      return value;
    }) as typeof fs.readFileSync);
    try { expect(migrateLegacySpool(routeA, mycoHome)).toMatchObject({ status: 'held', reason: 'Legacy spool changed during validation' }); }
    finally { guard.mockRestore(); }
    expect(migrateLegacySpool(routeA, mycoHome)).toMatchObject({ status: 'migrated', copied: 1 });
    const target = new MemberSpool(routeA, { mycoHome });
    expect(target.readRecords('validation-race')).toHaveLength(2);
    expect(migrateLegacySpool(routeA, mycoHome)).toMatchObject({ status: 'migrated', copied: 0 });
    expect(target.readRecords('validation-race')).toHaveLength(2);
  });

  it('waits a quiet grace window, moves retained bytes aside, and copies appends before and after retirement once', async () => {
    const rig = await memberRig({ projectId });
    writeRegistryEntry({ ...binding(routeA.serverUrl), token: rig.token, expiresAt: rig.expiresAt }, { mycoHome });
    const source = legacy();
    const start = Date.now();
    appendPrompt(source, 'retire', 'first');
    expect(migrateLegacySpool(routeA, mycoHome, start).copied).toBe(1);
    migrateLegacySpool(routeA, mycoHome, start + LEGACY_SPOOL_RETIRE_GRACE_MS - 1);
    expect(listRetiredLegacySpoolDirs(mycoHome)).toEqual([]);
    appendPrompt(source, 'retire', 'before retirement');
    expect(migrateLegacySpool(routeA, mycoHome, start + LEGACY_SPOOL_RETIRE_GRACE_MS).copied).toBe(1);
    expect(listRetiredLegacySpoolDirs(mycoHome)).toEqual([]);
    const open = fs.openSync(path.join(source.dir, 'retire.jsonl'), 'a');
    try {
      migrateLegacySpool(routeA, mycoHome, start + 2 * LEGACY_SPOOL_RETIRE_GRACE_MS);
      const archives = listRetiredLegacySpoolDirs(mycoHome);
      expect(archives).toHaveLength(1);
      expect(fs.readFileSync(path.join(archives[0], 'retire.jsonl'), 'utf8')).toContain('before retirement');
      expect(fs.existsSync(path.join(source.dir, 'retire.jsonl'))).toBe(false);
      const late = promptEvent({ agent: 'claude-code', sessionId: 'retire', stage: source.stagerFor('retire') }, { promptId: mintId(), text: 'open descriptor append '.repeat(25_000) });
      const record = { ...late.envelope, _memberProtocol: 1, _blobSource: late.blobSource };
      fs.writeSync(open, JSON.stringify(record) + '\n');
      appendPrompt(source, 'retire', 'after retirement');
      const copied = migrateLegacySpool(routeA, mycoHome, start + 2 * LEGACY_SPOOL_RETIRE_GRACE_MS + 1);
      expect(copied).toMatchObject({ status: 'migrated', copied: 2 });
      const target = new MemberSpool(routeA, { mycoHome });
      expect(target.readRecords('retire')).toHaveLength(4);
      expect(new Set(target.readRecords('retire').map((record) => record!.eventId)).size).toBe(4);
      const client = new ServerClient({ ...routeA, token: rig.token }, rig.fetch);
      expect(await target.drainSession('retire', client, unboundedBudget())).toMatchObject({ acked: 4, remaining: 0 });
      // Recreated legacy journals can repeat settled event IDs.
      fs.appendFileSync(path.join(source.dir, 'retire.jsonl'), JSON.stringify(record) + '\n');
      expect(migrateLegacySpool(routeA, mycoHome).copied).toBe(0);
      expect(await target.drainSession('retire', client, unboundedBudget())).toMatchObject({ acked: 0 });
      expect(rig.rows("events WHERE kind='prompt'")).toBe(4);
    } finally { fs.closeSync(open); }
  });

  it('keeps unreadable payload bytes retryable through source retirement and delivers after the read recovers', async () => {
    const rig = await memberRig({ projectId });
    writeRegistryEntry({ ...binding(routeA.serverUrl), token: rig.token, expiresAt: rig.expiresAt }, { mycoHome });
    const source = legacy();
    const ctx = { agent: 'claude-code', sessionId: 'retired-blob', stage: source.stagerFor('retired-blob') };
    const event = promptEvent(ctx, { promptId: mintId(), text: 'retained payload '.repeat(25_000) });
    source.captureAs({}).append('retired-blob', event);
    const file = event.blobSource!.path;
    const read = fs.readFileSync.bind(fs);
    const guard = spyOn(fs, 'readFileSync').mockImplementation(((at: fs.PathOrFileDescriptor, options?: unknown) => {
      if (String(at) === file || String(at).includes(path.join('retired-spool', projectId)) && String(at).endsWith(event.blobSource!.sha256)) throw Object.assign(new Error('retained staging unreadable'), { code: 'EACCES' });
      return read(at, options as never);
    }) as typeof fs.readFileSync);
    const now = Date.now();
    const target = new MemberSpool(routeA, { mycoHome });
    const client = new ServerClient({ ...routeA, token: rig.token }, rig.fetch);
    try {
      expect(migrateLegacySpool(routeA, mycoHome, now).status).toBe('migrated');
      // Quiet source validation permits move-aside while the payload remains locally retryable.
      migrateLegacySpool(routeA, mycoHome, now + LEGACY_SPOOL_RETIRE_GRACE_MS);
      expect(listRetiredLegacySpoolDirs(mycoHome)).toHaveLength(1);
      await target.drainSession('retired-blob', client, unboundedBudget(), { now: () => now + LEGACY_SPOOL_RETIRE_GRACE_MS });
      await target.drainSession('retired-blob', client, unboundedBudget(), { now: () => now + LEGACY_SPOOL_RETIRE_GRACE_MS + 60_000 });
      expect(target.depth('retired-blob')).toBe(1);
      expect(new CaptureLossLedger(target.dir).read().payloads).toBe(0);
    } finally { guard.mockRestore(); }
    await target.drainSession('retired-blob', client, unboundedBudget(), { now: () => now + LEGACY_SPOOL_RETIRE_GRACE_MS + 3_600_000 });
    expect(target.depth('retired-blob')).toBe(0);
    expect(rig.rows("events WHERE kind='prompt'")).toBe(1);
    expect(new CaptureLossLedger(target.dir).read().payloads).toBe(0);
  });
});
