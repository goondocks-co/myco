/**
 * The member journal, format 2 (#1561 PR 2): what it keeps through a crash, a full disk, a held record and a lock file
 * retired under a waiting writer.
 *
 * - G4a: a write cut off part-way (a killed hook, a full disk) loses at most its own line; the next append starts a
 *   fresh line, and the journal still deletes once delivered.
 * - G4f: a held event holds its own lane only. The session's transcript still ships, and only after the session's start.
 * - A plugin-written transcript a pointer has not shipped is never aged out.
 * - Retirement: a session's lock file outlives its journal, and goes only with its state, under the lock.
 *
 * G4i, the lock's identity check, is in `tests/utils/lock-file-identity.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unboundedBudget } from '@myco/member/budget.js';
import { mintId, promptEvent, sessionStartEvent, type EnvelopeContext } from '@myco/member/envelope.js';
import { bufferLockPath, retireSessionFiles, sessionStatePath, updateSessionState } from '@myco/member/session-state.js';
import { prunePluginTranscripts } from '@myco/member/retention.js';
import { type SpoolRecord } from '@myco/member/spool.js';
import { MemberSpool } from '@myco/member/capture-observations.js';
import { shipSessionTranscripts, transcriptPointerFor } from '@myco/member/transcript.js';
import { ServerClient } from './helpers/env-client.js';
import { memberRig, tempMycoHome, type MemberRig } from './helpers/server.js';

let mycoHome: string;
const savedHome = process.env.MYCO_HOME;
const origErr = process.stderr.write.bind(process.stderr);
beforeEach(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
  (process.stderr as unknown as { write: (c: unknown) => boolean }).write = (() => true) as never;
});
afterEach(() => {
  process.env.MYCO_HOME = savedHome;
  (process.stderr as unknown as { write: unknown }).write = origErr;
});

const SRC = path.resolve(import.meta.dir, '..', '..', 'packages', 'myco', 'src');
const clientFor = (rig: MemberRig) => new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch);
const ctxFor = (spool: MemberSpool, sessionId: string): EnvelopeContext => ({ agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' });
const prompt = (ctx: EnvelopeContext, text = 'hello there') => promptEvent(ctx, { promptId: mintId(), text });
const journal = (spool: MemberSpool, sessionId: string) => path.join(spool.dir, `${sessionId}.jsonl`);

/** A transcript file of `n` lines, under a temp dir outside $TMPDIR's per-user tree. */
function transcriptFile(name: string, lines: number): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-journal-tx-'));
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, Array.from({ length: lines }, (_, i) => JSON.stringify({ type: 'user', message: { role: 'user', content: `line ${i}` } })).join('\n') + '\n');
  return file;
}

describe('the journal, format 2', () => {
  it('loses only a line a write cut off, never the record after it, and still deletes the journal once delivered (G4a)', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-torn');
    spool.captureAs({}).append('sess-torn', prompt(ctx, 'before the crash'));
    // What a writer killed mid-line, or stopped by a full disk, leaves behind.
    fs.appendFileSync(journal(spool, 'sess-torn'), '{"eventId":"0192a0c0-0000-7000-8000-000000000000","kind":"prom');
    spool.captureAs({}).append('sess-torn', prompt(ctx, 'after the crash'));

    const lines = spool.readRecords('sess-torn');
    expect(lines.map((l) => (l === null ? null : (l as SpoolRecord).kind))).toEqual(['prompt', null, 'prompt']);
    const drained = await spool.drainSession('sess-torn', clientFor(rig), unboundedBudget());
    expect(drained).toMatchObject({ acked: 2, refused: 1, remaining: 0, endedBy: 'drained' });
    expect(rig.rows('events')).toBe(2);
    // The torn line is logged, and pins nothing: the journal is gone.
    expect(fs.existsSync(journal(spool, 'sess-torn'))).toBe(false);
    expect(spool.readRefused().entries.map((e) => e.reason)).toEqual(['unparsable spool line']);
  });

  it('loses no completed append across writers killed at random points mid-write (G4a)', async () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const sessionId = 'sess-killed';
    const script = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'myco-journal-kill-')), 'writer.ts');
    fs.writeFileSync(script, [
      `import { MemberSpool } from ${JSON.stringify(path.join(SRC, 'member', 'spool.ts'))};`,
      `import { mintId, promptEvent } from ${JSON.stringify(path.join(SRC, 'member', 'envelope.ts'))};`,
      `const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome: process.env.MYCO_HOME });`,
      `const ctx = { agent: 'claude-code', sessionId: ${JSON.stringify(sessionId)}, stage: spool.stagerFor(${JSON.stringify(sessionId)}), version: 't' };`,
      `const text = 'x'.repeat(48_000);`,
      `for (;;) { spool.captureAs({}).append(${JSON.stringify(sessionId)}, promptEvent(ctx, { promptId: mintId(), text })); process.stdout.write('+'); }`,
    ].join('\n'));
    let completed = 0;
    const KILLS = 30;
    for (let k = 0; k < KILLS; k++) {
      const child = spawn(process.execPath, [script], { env: { ...process.env, MYCO_HOME: mycoHome }, stdio: ['ignore', 'pipe', 'ignore'] });
      let done = 0;
      let started: () => void = () => {};
      const writing = new Promise<void>((r) => { started = r; });
      child.stdout.on('data', (chunk: Buffer) => { done += chunk.toString().length; started(); });
      // Killed at a random point once it is writing, so the kill lands mid-append as often as between appends.
      await Promise.race([writing, new Promise((r) => setTimeout(r, 10_000))]);
      await new Promise((r) => setTimeout(r, Math.floor(Math.random() * 25)));
      child.kill('SIGKILL');
      await new Promise((r) => child.on('exit', r));
      completed += done;
    }
    spool.captureAs({}).append(sessionId, prompt(ctxFor(spool, sessionId), 'the sentinel'));
    const lines = spool.readRecords(sessionId);
    const parsed = lines.filter((l) => l !== null);
    const torn = lines.length - parsed.length;
    // Every append a writer finished before it was killed is still a whole line, and the sentinel after them too.
    expect(parsed.length).toBeGreaterThanOrEqual(completed + 1);
    expect(torn).toBeLessThanOrEqual(KILLS);
    // Not vacuous: the writers did get appends in before they were killed.
    expect(completed).toBeGreaterThan(KILLS);
    expect((lines.at(-1) as SpoolRecord).payload.text).toBe('the sentinel');
  }, 120_000);
});

describe('the two lanes (G4f)', () => {
  it('holds a transcript back while its session\'s start is still waiting, then ships it after the start', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = ctxFor(spool, 'sess-ordered');
    spool.captureAs({}).append('sess-ordered', sessionStartEvent(ctx, { branch: 'main', startedAt: Date.now(), originPath: '/work' }));
    const file = transcriptFile('sess-ordered', 2);
    updateSessionState(spool.dir, 'sess-ordered', (s) => { s.transcript = transcriptPointerFor(file, 'machine_1')!; s.agent = 'claude-code'; });

    const early = await shipSessionTranscripts(ctx, spool, clientFor(rig), unboundedBudget(), { machineId: 'machine_1' });
    expect(early).toEqual({ shipped: 0, endedBy: 'ordered' });
    expect(spool.hasTranscriptBacklog('sess-ordered')).toBe(true);
    expect(rig.env.sqlite.query(`SELECT COUNT(*) AS n FROM events`).get()).toEqual({ n: 0 });

    await spool.drainSession('sess-ordered', clientFor(rig), unboundedBudget());
    const after = await shipSessionTranscripts(ctx, spool, clientFor(rig), unboundedBudget(), { machineId: 'machine_1' });
    expect(after).toEqual({ shipped: 1, endedBy: 'done' });
  });
});

describe('plugin-written transcripts', () => {
  it('never ages out a plugin-written transcript a pointer has not shipped to its end', () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const root = path.join(mycoHome, 'member', 'transcripts', 'opencode');
    fs.mkdirSync(root, { recursive: true });
    const behind = path.join(root, 'sess-behind.jsonl');
    const shipped = path.join(root, 'sess-shipped.jsonl');
    for (const file of [behind, shipped]) fs.writeFileSync(file, '{"type":"user"}\n');
    updateSessionState(spool.dir, 'sess-behind', (s) => { s.transcript = transcriptPointerFor(behind, 'machine_1')!; });
    updateSessionState(spool.dir, 'sess-shipped', (s) => {
      const pointer = transcriptPointerFor(shipped, 'machine_1')!;
      s.transcript = { ...pointer, nextOffset: fs.statSync(shipped).size };
    });
    const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000);
    for (const file of [behind, shipped]) fs.utimesSync(file, old, old);
    fs.writeFileSync(`${shipped}.destination.json`, JSON.stringify({ serverUrl: 'https://s', projectId: 'proj_1' }), { mode: 0o600 });
    expect(prunePluginTranscripts(Date.now(), process.env, mycoHome)).toBe(1);
    expect(fs.existsSync(behind)).toBe(true);
    expect(fs.existsSync(shipped)).toBe(false);
  });
});

describe('a session\'s lock file', () => {
  it('outlives its delivered journal, and is retired only with its state, under the lock, when no journal remains', async () => {
    const rig = await memberRig();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    spool.captureAs({}).append('sess-lock', prompt(ctxFor(spool, 'sess-lock')));
    const before = fs.statSync(bufferLockPath(spool.dir, 'sess-lock')).ino;
    await spool.drainSession('sess-lock', clientFor(rig), unboundedBudget());
    expect(fs.existsSync(journal(spool, 'sess-lock'))).toBe(false);
    // The state is still locked on this file, so the drain leaves it: the same file, never one made again.
    expect(fs.statSync(bufferLockPath(spool.dir, 'sess-lock')).ino).toBe(before);

    spool.captureAs({}).append('sess-lock', prompt(ctxFor(spool, 'sess-lock'), 'a new turn'));
    expect(retireSessionFiles(spool.dir, 'sess-lock', () => true)).toBe(false);
    expect(fs.existsSync(sessionStatePath(spool.dir, 'sess-lock'))).toBe(true);

    await spool.drainSession('sess-lock', clientFor(rig), unboundedBudget());
    expect(retireSessionFiles(spool.dir, 'sess-lock', () => false)).toBe(false);
    expect(retireSessionFiles(spool.dir, 'sess-lock', () => true)).toBe(true);
    expect(fs.existsSync(sessionStatePath(spool.dir, 'sess-lock'))).toBe(false);
    // Gone on every platform: on Windows it is unlinked once the lock is let go, and nothing else holds it open here.
    expect(fs.existsSync(bufferLockPath(spool.dir, 'sess-lock'))).toBe(false);
  });
});
