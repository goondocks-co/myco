import { describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { unboundedBudget } from '@myco/member/budget.js';
import { mintId, promptEvent } from '@myco/member/envelope.js';
import { appendPending, flushPending, pendingSpool } from '@myco/member/pending.js';
import { readSessionState } from '@myco/member/session-state.js';
import { MemberSpool } from '@myco/member/spool.js';
import { ServerClient } from './helpers/env-client.js';
import { memberRig, tempMycoHome } from './helpers/server.js';

const LARGE = 'capture'.repeat(50_000);
const context = (spool: MemberSpool, sessionId: string) => ({ agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: '2.0.0-test' });

describe('staged capture durability', () => {
  it('repairs a torn content-addressed object before returning its reference and accepts the capture once', async () => {
    const mycoHome = tempMycoHome();
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const ctx = context(spool, 'torn');
    const first = promptEvent(ctx, { promptId: mintId(), text: LARGE });
    fs.truncateSync(first.blobSource!.path, 1);
    const next = promptEvent(ctx, { promptId: mintId(), text: LARGE });
    expect(fs.readFileSync(next.blobSource!.path, 'utf8')).toBe(LARGE);
    spool.captureAs({}).append('torn', next);
    const rig = await memberRig();
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch);
    expect(await spool.drainSession('torn', client, unboundedBudget())).toMatchObject({ acked: 1, refused: 0, remaining: 0 });
    expect(rig.rows('events')).toBe(1);
  });

  it('holds corrupt local bytes before a terminal server digest refusal can consume the receipt', async () => {
    const spool = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome: tempMycoHome() });
    const event = promptEvent(context(spool, 'corrupt'), { promptId: mintId(), text: LARGE });
    spool.captureAs({}).append('corrupt', event);
    fs.truncateSync(event.blobSource!.path, 1);
    const rig = await memberRig();
    const client = new ServerClient({ serverUrl: 'https://s', token: rig.token, projectId: 'proj_1' }, rig.fetch);
    expect(await spool.drainSession('corrupt', client, unboundedBudget())).toMatchObject({ refused: 0, remaining: 1, endedBy: 'unreadable' });
    spool.stagerFor('corrupt')(Buffer.from(LARGE), event.blobSource!.mediaType);
    expect(await spool.drainSession('corrupt', client, unboundedBudget())).toMatchObject({ acked: 1, remaining: 0 });
  });

  it('an interrupted pending move can replay the same envelopes without duplicating the target journal', () => {
    const mycoHome = tempMycoHome();
    const repo = { root: path.join(mycoHome, 'repo'), rootKey: 'c'.repeat(32), serverUrl: 'https://s' };
    const opts = { login: {}, mycoHome, now: Date.now() };
    const source = pendingSpool(repo, opts)!;
    const event = promptEvent(context(source, 'replay'), { promptId: mintId(), text: LARGE });
    appendPending(repo, 'replay', [event], (state) => { state.prompts.receipt = 'id'; }, opts);
    const target = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
    const journal = path.join(source.dir, 'replay.jsonl');
    const rm = fs.rmSync;
    const interrupt = spyOn(fs, 'rmSync').mockImplementation(((...args: Parameters<typeof fs.rmSync>) => {
      if (String(args[0]) === journal) throw Object.assign(new Error('interrupted move'), { code: 'EIO' });
      return rm(...args);
    }) as typeof fs.rmSync);
    try { expect(() => flushPending(repo.rootKey, target, opts)).toThrow('interrupted move'); }
    finally { interrupt.mockRestore(); }
    expect(source.readRecords('replay')).toHaveLength(1);
    expect(target.readRecords('replay')).toHaveLength(1);
    expect(flushPending(repo.rootKey, target, opts)).toBe(1);
    expect(target.readRecords('replay')).toHaveLength(1);
    expect(readSessionState(target.dir, 'replay').prompts.receipt).toBe('id');
  });
});
