import { CaptureLossLedger } from '@myco/member/capture-observations.js';
import { describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { unboundedBudget } from '@myco/member/budget.js';
import { mintId, promptEvent, sessionStartEvent } from '@myco/member/envelope.js';
import { projectDiagnostics } from '@myco/member/diagnostics.js';
import { MemberSpool } from '@myco/member/spool.js';
import { ServerClient } from './helpers/env-client.js';
import { memberRig, tempMycoHome } from './helpers/server.js';
import { registerTestMember } from './helpers/hooks.js';
import { runStatus } from '@myco/cli/member.js';
import { updateSessionState, readSessionState } from '@myco/member/session-state.js';

const TEXT = 'durable capture '.repeat(25_000);

describe('payload loss disposition', () => {
  it('confirms deletion across retries, sends blob_absent, delivers the tail and reports one visible loss', async () => {
    const mycoHome = tempMycoHome();
    const rig = await memberRig();
    const entry = registerTestMember({ root: '/repo-loss', serverUrl: 'https://s', token: rig.token, projectId: 'proj_1', mycoHome });
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = { agent: 'claude-code', sessionId: 'deleted', stage: spool.stagerFor('deleted') };
    const lost = promptEvent(ctx, { promptId: mintId(), text: TEXT });
    const tail = promptEvent(ctx, { promptId: mintId(), text: 'after missing bytes' });
    spool.captureAs({}).appendAndRecord('deleted', [sessionStartEvent(ctx, {}), lost, tail]);
    fs.unlinkSync(lost.blobSource!.path);
    const answers: string[] = [];
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, async (input, init) => {
      const response = await rig.fetch(input, init);
      if (new URL(String(input)).pathname === '/events') {
        const body = await response.clone().json() as { code?: string };
        answers.push(body.code ?? 'acked');
      }
      return response;
    });
    const now = Date.now();
    await spool.drainSession('deleted', client, unboundedBudget(), { now: () => now });
    expect(rig.rows("events WHERE kind='prompt'")).toBe(1);
    expect(spool.depth('deleted')).toBe(1);
    spool.captureAs({}).append('deleted', promptEvent(ctx, { promptId: mintId(), text: 'fresh capture during payload backoff' }));
    await spool.drainSession('deleted', client, unboundedBudget(), { now: () => now + 1_000, honourRetry: true });
    expect(rig.rows("events WHERE kind='prompt'")).toBe(2);
    expect(spool.depth('deleted')).toBe(1);
    await spool.drainSession('deleted', client, unboundedBudget(), { now: () => now + 60_000 });
    expect(answers).toContain('blob_absent');
    expect(spool.depth('deleted')).toBe(0);
    expect(projectDiagnostics(entry, mycoHome, now).captureLoss).toMatchObject({ readable: true, payloads: 1, plans: 0 });
    const lines: string[] = [];
    runStatus(['--all'], { mycoHome, stdout: (line) => lines.push(line) });
    expect(lines.some((line) => line.includes('lost:') && line.includes('1 payload'))).toBe(true);
  });

  it.each(['EACCES', 'EIO'])('keeps %s bytes retryable while delivering later records', async (code) => {
    const mycoHome = tempMycoHome();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = { agent: 'claude-code', sessionId: code, stage: spool.stagerFor(code) };
    const first = promptEvent(ctx, { promptId: mintId(), text: TEXT });
    spool.captureAs({}).appendAndRecord(code, [sessionStartEvent(ctx, {}), first, promptEvent(ctx, { promptId: mintId(), text: 'healthy tail' })]);
    const rig = await memberRig();
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch);
    const read = fs.readFileSync.bind(fs);
    const fault = spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, options?: unknown) => {
      if (String(file) === first.blobSource!.path) throw Object.assign(new Error('temporary read failure'), { code });
      return read(file, options as never);
    }) as typeof fs.readFileSync);
    try {
      await spool.drainSession(code, client, unboundedBudget());
      expect(rig.rows("events WHERE kind='prompt'")).toBe(1);
      expect(spool.depth(code)).toBe(1);
      await spool.drainSession(code, client, unboundedBudget(), { now: () => Date.now() + 3_600_000 });
      expect(spool.depth(code)).toBe(1);
      expect(new CaptureLossLedger(spool.dir).read().payloads).toBe(0);
    } finally { fault.mockRestore(); }
    await spool.drainSession(code, client, unboundedBudget(), { now: () => Date.now() + 7_200_000 });
    expect(spool.depth(code)).toBe(0);
    expect(rig.rows("events WHERE kind='prompt'")).toBe(2);
  });

  it('keeps the held record after a crash immediately following journal replacement', async () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome: tempMycoHome() });
    const ctx = { agent: 'claude-code', sessionId: 'crash', stage: spool.stagerFor('crash') };
    const rig = await memberRig();
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch);
    const start = sessionStartEvent(ctx, {});
    const lost = promptEvent(ctx, { promptId: mintId(), text: TEXT });
    spool.captureAs({}).appendAndRecord('crash', [start, lost, promptEvent(ctx, { promptId: mintId(), text: 'tail' })]);
    await client.postEvent(start.envelope, unboundedBudget(), spool);
    updateSessionState(spool.dir, 'crash', (state) => { state.highWater = 1; });
    fs.unlinkSync(lost.blobSource!.path);
    const rename = fs.renameSync.bind(fs);
    const fault = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      rename(from, to);
      if (String(to) === path.join(spool.dir, 'crash.jsonl')) throw Object.assign(new Error('crash after publication'), { code: 'EIO' });
    });
    const now = Date.now();
    try { await expect(spool.drainSession('crash', client, unboundedBudget(), { now: () => now })).rejects.toThrow('crash after publication'); }
    finally { fault.mockRestore(); }
    expect(readSessionState(spool.dir, 'crash').highWater).toBe(0);
    expect(spool.depth('crash')).toBe(1);
    await spool.drainSession('crash', client, unboundedBudget(), { now: () => now + 60_000 });
    expect(spool.depth('crash')).toBe(0);
    expect(new CaptureLossLedger(spool.dir).read().payloads).toBe(1);
    expect(rig.rows("events WHERE kind='prompt'")).toBe(1);
  });
});
