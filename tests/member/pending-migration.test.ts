import { describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { mintId, promptEvent, responseEvent, sessionStartEvent } from '@myco/member/envelope.js';
import { readCaptureLoss } from '@myco/member/capture-loss.js';
import { appendPending, flushPending, pendingDir, pendingSpool } from '@myco/member/pending.js';
import { REGISTRY_VERSION, writeRegistryEntry } from '@myco/member/registry.js';
import { MemberSpool } from '@myco/member/spool.js';
import { tempMycoHome } from './helpers/server.js';

function fixture() {
  const mycoHome = tempMycoHome();
  const repo = { root: path.join(mycoHome, 'repo'), rootKey: 'd'.repeat(32), serverUrl: 'https://s' };
  fs.mkdirSync(repo.root);
  const opts = { login: {}, mycoHome, now: Date.now() };
  const held = pendingSpool(repo, opts)!;
  const live = new MemberSpool({ projectId: 'proj_1', serverUrl: 'https://s' }, { mycoHome });
  const context = (sessionId: string) => ({ agent: 'claude-code', sessionId, stage: held.stagerFor(sessionId), now: () => opts.now });
  return { mycoHome, repo, opts, held, live, context };
}

function join(f: ReturnType<typeof fixture>, token = 'fixture-token') {
  writeRegistryEntry({ version: REGISTRY_VERSION, root: f.repo.root, projectId: 'proj_1', serverUrl: 'https://s', token, machineId: 'machine_1', joinedAt: f.opts.now, updatedAt: f.opts.now }, { mycoHome: f.mycoHome });
}

describe('pending migration', () => {
  it('precedes a new same-session response with its held prompt and deduplicates a replay', () => {
    const f = fixture();
    const promptId = mintId();
    const old = promptEvent(f.context('ordered'), { promptId, text: 'before' });
    appendPending(f.repo, 'ordered', [old], undefined, f.opts);
    const fresh = responseEvent({ agent: 'claude-code', sessionId: 'ordered', stage: f.live.stagerFor('ordered'), now: () => f.opts.now + 1 },
      { promptId, text: 'after' });
    f.live.captureAs({}).append('ordered', fresh);
    expect(f.live.readRecords('ordered').map((record) => record?.kind)).toEqual(['response']);
    expect(flushPending(f.repo.rootKey, f.live, f.opts)).toBe(1);
    expect(f.live.readRecords('ordered').map((record) => record?.kind)).toEqual(['prompt', 'response']);
    expect(flushPending(f.repo.rootKey, f.live, f.opts)).toBe(0);
    expect(f.live.readRecords('ordered').map((record) => record?.eventId)).toEqual([old.envelope.eventId, fresh.envelope.eventId]);
  });

  it('moves later sessions when one pending journal cannot be read, and routes joined capture to live', () => {
    const f = fixture();
    const old = sessionStartEvent(f.context('unreadable'), { startedAt: f.opts.now, originPath: f.repo.root });
    const later = sessionStartEvent(f.context('later'), { startedAt: f.opts.now, originPath: f.repo.root });
    appendPending(f.repo, 'unreadable', [old], undefined, f.opts);
    appendPending(f.repo, 'later', [later], undefined, f.opts);
    join(f);
    const read = fs.readFileSync.bind(fs);
    const fault = spyOn(fs, 'readFileSync').mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
      if (String(args[0]) === path.join(pendingDir(f.repo.rootKey, f.mycoHome, 'https://s'), 'unreadable.jsonl')) throw Object.assign(new Error('injected read failure'), { code: 'EIO' });
      return Reflect.apply(read, fs, args);
    }) as typeof fs.readFileSync);
    try {
      expect(flushPending(f.repo.rootKey, f.live, f.opts)).toBe(1);
      const fresh = sessionStartEvent(f.context('fresh'), { startedAt: f.opts.now, originPath: f.repo.root });
      expect(appendPending(f.repo, 'fresh', [fresh], undefined, f.opts)).toBe('project');
      expect(f.live.readRecords('fresh').map((line) => line?.eventId)).toEqual([fresh.envelope.eventId]);
      expect(f.held.readRecords('fresh')).toEqual([]);
    } finally { fault.mockRestore(); }
    expect(flushPending(f.repo.rootKey, f.live, f.opts)).toBe(1);
    expect(f.live.readRecords('unreadable').map((line) => line?.eventId)).toEqual([old.envelope.eventId]);
  });

  it('moves readable records around a damaged pending line and counts that line as lost', () => {
    const f = fixture();
    const before = sessionStartEvent(f.context('damaged'), { startedAt: f.opts.now, originPath: f.repo.root });
    const after = sessionStartEvent(f.context('damaged'), { startedAt: f.opts.now + 1, originPath: f.repo.root });
    appendPending(f.repo, 'damaged', [before], undefined, f.opts);
    fs.appendFileSync(path.join(pendingDir(f.repo.rootKey, f.mycoHome, 'https://s'), 'damaged.jsonl'), '{broken}\n');
    appendPending(f.repo, 'damaged', [after], undefined, f.opts);
    expect(flushPending(f.repo.rootKey, f.live, f.opts)).toBe(2);
    expect(f.live.readRecords('damaged').map((line) => line?.eventId)).toEqual([before.envelope.eventId, after.envelope.eventId]);
    expect(readCaptureLoss(f.live.dir)).toMatchObject({ readable: true, records: 1 });
    expect(fs.existsSync(path.join(pendingDir(f.repo.rootKey, f.mycoHome, 'https://s'), 'damaged.jsonl'))).toBe(false);
    expect(flushPending(f.repo.rootKey, f.live, f.opts)).toBe(0);
    expect(f.live.readRecords('damaged')).toHaveLength(2);
    expect(readCaptureLoss(f.live.dir)).toMatchObject({ readable: true, records: 1 });
  });
});
