/**
 * The member helper: one helper per project at a time, under a lock the operating system releases when it dies;
 * passes until nothing new arrives for a short linger; never past its deadline. No kick is lost: not one that lands as
 * the helper lets go, nor one during its last pass before the deadline, nor one during a pass that fails. A turn's or
 * a session's end dials past the offline latch; any other kick waits for it. A kick the helper cannot outlive is
 * logged and answered so its caller ships inline.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { helperPass, runHelperVerb } from '@myco/cli/member-helper.js';
import { helperLogPath, helperPaths, kickHelper, runHelper, shipsInline, type KickOutcome } from '@myco/member/helper.js';
import { updateSessionState } from '@myco/member/session-state.js';
import { machineSettingsPath } from '@myco/member/registry.js';
import { mintId, promptEvent } from '@myco/member/envelope.js';
import { MemberSpool } from '@myco/member/spool.js';
import type { DetachedSpawn } from '@myco/runtime/spawn-detached.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { classifySqliteError } from '@myco-server-worker/platform/bun/sqlite.js';
import { memberRig, tempMycoHome } from './helpers/server.js';
import { SWEEP_INTERVAL_MS } from '@myco/member/sweep.js';
import { registerTestMember } from './helpers/hooks.js';
import { withAsk } from '@myco/member/context-cache.js';
import { queuePromptRecall } from '@myco/member/prompt-context.js';

const PROJECT = 'proj_1';
let mycoHome: string;
const savedHome = process.env.MYCO_HOME;
beforeEach(() => {
  mycoHome = tempMycoHome();
  process.env.MYCO_HOME = mycoHome;
});
afterEach(() => { process.env.MYCO_HOME = savedHome; });

/** A clock the helper's own sleeps advance, so a linger or a deadline costs no wall time. */
function fakeTime(start = 1_000_000) {
  let t = start;
  return { now: () => t, sleep: async (ms: number) => { t += ms; }, advance: (ms: number) => { t += ms; } };
}

describe('the member helper', () => {
  it('loses no kick that lands as it lets go of the lock', async () => {
    const clock = fakeTime();
    const { dirty } = helperPaths(PROJECT, mycoHome, 'https://s');
    let releases = 0;
    let passes = 0;
    const result = await runHelper({
      projectId: PROJECT, serverUrl: 'https://s', mycoHome, ...clock,
      pass: async () => { passes += 1; },
      // A hook's kick between the helper's last look and its exit: it found the lock held, so it left only its mark.
      onReleased: () => { releases += 1; if (releases === 1) fs.writeFileSync(dirty, ''); },
    });
    expect(result).toEqual({ endedBy: 'idle', passes: 2 });
  });
});

describe('myco member helper', () => {
  for (const damage of ['loose-mode', 'truncated', 'foreign-owner', 'unreadable', 'directory'] as const) {
    it(`delivers capture with ${damage} machine-settings order file`, async () => {
      const rig = await memberRig();
      registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: 'https://s' });
      const spool = new MemberSpool({ projectId: PROJECT, serverUrl: 'https://s' }, { mycoHome });
      const sessionId = `sess-order-${damage}`;
      const ctx = { agent: 'claude-code', sessionId, stage: spool.stagerFor(sessionId), version: 't' };
      spool.captureAs({}).append(sessionId, promptEvent(ctx, { promptId: mintId(), text: 'must arrive' }));
      updateSessionState(spool.dir, sessionId, (state) => { state.contextAsks = withAsk(undefined, { kind: 'start', at: Date.now() }); });
      const orderFile = `${machineSettingsPath('https://s', mycoHome)}.order`;
      fs.mkdirSync(path.dirname(orderFile), { recursive: true, mode: 0o700 });
      if (damage === 'directory') fs.mkdirSync(orderFile, { mode: 0o700 });
      else fs.writeFileSync(orderFile, damage === 'truncated' ? '{"issued":' : '{"issued":999,"received":999}\n', { mode: damage === 'loose-mode' ? 0o644 : 0o600 });
      const realLstat = fs.lstatSync;
      const ownerStat = damage === 'foreign-owner' ? spyOn(fs, 'lstatSync').mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
        const result = Reflect.apply(realLstat, fs, [file, ...args]) as fs.Stats;
        return String(file) === orderFile ? Object.assign(Object.create(Object.getPrototypeOf(result)), result, { uid: result.uid + 1 }) : result;
      }) as typeof fs.lstatSync) : null;
      const realStat = fs.statSync;
      const unreadableStat = damage === 'unreadable' ? spyOn(fs, 'statSync').mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
        if (String(file) === orderFile) throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        return Reflect.apply(realStat, fs, [file, ...args]);
      }) as typeof fs.statSync) : null;
      const diagnostics: string[] = [];
      const write = damage === 'foreign-owner' ? spyOn(process.stderr, 'write').mockImplementation(((chunk: string) => {
        diagnostics.push(String(chunk));
        return true;
      }) as typeof process.stderr.write) : null;
      try {
        await helperPass({ projectId: PROJECT, serverUrl: 'https://s' }, mycoHome, { fetch: rig.fetch })(Date.now() + 15_000, { force: true });
      } finally { ownerStat?.mockRestore(); unreadableStat?.mockRestore(); write?.mockRestore(); }
      expect(rig.rows('events')).toBe(1);
      expect(spool.depth(sessionId)).toBe(0);
      if (damage === 'foreign-owner' && typeof process.getuid === 'function') expect(diagnostics.join('')).toContain('foreign-owner');
      if (damage === 'directory') expect(fs.statSync(orderFile).isDirectory()).toBe(true);
      else {
        expect(JSON.parse(fs.readFileSync(orderFile, 'utf-8')).issued).toBeGreaterThan(999);
        if (process.platform !== 'win32') expect(fs.statSync(orderFile).mode & 0o777).toBe(0o600);
      }
    });
  }

  it('ships the project\'s spool to its Deployment and logs what it did', async () => {
    const rig = await memberRig();
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: 'https://s' });
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: 'https://s' }, { mycoHome });
    const ctx = { agent: 'claude-code', sessionId: 'sess-helper', stage: spool.stagerFor('sess-helper'), version: 't' };
    for (const text of ['one', 'two', 'three']) spool.captureAs({}).append('sess-helper', promptEvent(ctx, { promptId: mintId(), text }));

    const result = await runHelperVerb(['--project', PROJECT, '--server', 'https://s', '--home', mycoHome], { fetch: rig.fetch, lingerMs: 0 });
    expect(result).toEqual({ endedBy: 'idle', passes: 1 });
    expect(rig.rows('events')).toBe(3);
    expect(fs.existsSync(path.join(spool.dir, 'sess-helper.jsonl'))).toBe(false);
    const log = fs.readFileSync(helperLogPath(mycoHome), 'utf-8');
    expect(log).toContain(`${PROJECT} [myco] helper: pass over 1 session(s), 3 record(s) and segment(s) delivered`);
  });
});

/** A detached start that runs the helper verb in this process, as the started process would; its runs are collected. */
function inProcessHelpers(deps: Parameters<typeof runHelperVerb>[1]) {
  const runs: Array<Promise<unknown>> = [];
  const starts: string[][] = [];
  const spawn: DetachedSpawn = (_command, args) => {
    const verb = args.slice(args.indexOf('helper') + 1);
    starts.push(verb);
    runs.push(runHelperVerb(verb, { ...deps, spawn }).catch((err: unknown) => err));
    return { started: true, pid: process.pid };
  };
  const settle = async () => {
    for (let done = 0; done < runs.length;) {
      const until = runs.length;
      await Promise.all(runs.slice(done, until));
      done = until;
    }
  };
  return { spawn, starts, settle };
}

describe('no kick is lost on the way out', () => {
  it('starts a successor at the deadline for a kick that landed during the last pass, which delivers it', async () => {
    const rig = await memberRig();
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: 'https://s' });
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: 'https://s' }, { mycoHome });
    const ctx = { agent: 'claude-code', sessionId: 'sess-late', stage: spool.stagerFor('sess-late'), version: 't' };
    spool.captureAs({}).append('sess-late', promptEvent(ctx, { promptId: mintId(), text: 'before' }));
    const clock = fakeTime(Date.now());
    const deps = { fetch: rig.fetch, keepStderr: true, lingerMs: 0, deadlineMs: 10_000, now: clock.now, sleep: clock.sleep };
    const successors = inProcessHelpers(deps);
    let passes = 0;
    const realPass = helperPass({ projectId: PROJECT, serverUrl: 'https://s' }, mycoHome, { fetch: rig.fetch, now: clock.now });
    const first = await runHelperVerb(['--project', PROJECT, '--server', 'https://s', '--home', mycoHome], {
      ...deps,
      spawn: successors.spawn,
      pass: async (deadline, opts) => {
        const result = await realPass(deadline, opts);
        passes += 1;
        // The Stop hook of a busy turn: it appends and kicks while the helper holds the lock, then the pass runs out the clock.
        spool.captureAs({}).append('sess-late', promptEvent(ctx, { promptId: mintId(), text: 'the turn\'s last words' }));
        expect(kickHelper({ projectId: PROJECT, serverUrl: 'https://s', mycoHome, reason: 'turn-end', spawn: () => { throw new Error('a running helper is not started again'); } })).toEqual({ kind: 'running', contained: false });
        clock.advance(20_000);
        return result;
      },
    });
    expect(first).toEqual({ endedBy: 'deadline', passes: 1, successor: 'started' });
    await successors.settle();
    expect(successors.starts).toHaveLength(1);
    expect(rig.rows('events')).toBe(2);
    expect(fs.existsSync(path.join(spool.dir, 'sess-late.jsonl'))).toBe(false);
    expect(passes).toBe(1);
  });

  it('logs a pass that fails, puts its marks back, and starts a successor that delivers the work', async () => {
    const rig = await memberRig();
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: 'https://s' });
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: 'https://s' }, { mycoHome });
    const ctx = { agent: 'claude-code', sessionId: 'sess-fail', stage: spool.stagerFor('sess-fail'), version: 't' };
    spool.captureAs({}).append('sess-fail', promptEvent(ctx, { promptId: mintId(), text: 'kept' }));
    // A turn's end asked for a probe past the latch: the failed pass must not spend it.
    kickHelper({ projectId: PROJECT, serverUrl: 'https://s', mycoHome, reason: 'turn-end', spawn: () => ({ started: false }) });
    const forces: boolean[] = [];
    const realPass = helperPass({ projectId: PROJECT, serverUrl: 'https://s' }, mycoHome, { fetch: rig.fetch });
    const successors = inProcessHelpers({ fetch: rig.fetch, lingerMs: 0, keepStderr: true, pass: async (deadline, opts) => { forces.push(opts.force); return realPass(deadline, opts); } });
    const failed = runHelperVerb(['--project', PROJECT, '--server', 'https://s', '--home', mycoHome], {
      fetch: rig.fetch, lingerMs: 0, spawn: successors.spawn,
      pass: async () => { throw new Error('the disk went away'); },
    });
    await expect(failed).rejects.toThrow('the disk went away');
    const log = fs.readFileSync(helperLogPath(mycoHome), 'utf-8');
    expect(log).toContain(`${PROJECT} [myco] helper: a pass failed: the disk went away`);
    expect(log).toContain('by a failed pass; a successor takes its work');
    expect(successors.starts).toEqual([['--project', PROJECT, '--server', 'https://s', '--home', mycoHome, '--after-failure']]);
    await successors.settle();
    expect(rig.rows('events')).toBe(1);
    // The probe the turn's end asked for went to the successor's pass, not to the pass that failed.
    expect(forces).toEqual([true]);
    expect(fs.existsSync(helperPaths(PROJECT, mycoHome, 'https://s').probe)).toBe(false);
  });
});

describe('the offline latch', () => {
  it('holds an ordinary kick\'s pass back, and lets a turn\'s or a session\'s end dial past it', async () => {
    const rig = await memberRig();
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: 'https://s' });
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: 'https://s' }, { mycoHome });
    const ctx = { agent: 'claude-code', sessionId: 'sess-latch', stage: spool.stagerFor('sess-latch'), version: 't' };
    const promptId = mintId();
    spool.captureAs({}).append('sess-latch', promptEvent(ctx, { promptId, text: 'while offline' }));
    updateSessionState(spool.dir, 'sess-latch', state => { queuePromptRecall(state, { kind: 'prompt', promptId, text: 'while offline', at: Date.now(), agent: 'claude-code' }, { late: true }); });
    spool.markOffline(Date.now(), {});
    const noSpawn: DetachedSpawn = () => ({ started: true });
    let recalled = false;
    const helper = () => runHelperVerb(['--project', PROJECT, '--server', 'https://s', '--home', mycoHome], { fetch: async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname === '/context/prompt') recalled = true;
      return rig.fetch(request);
    }, lingerMs: 0, waits: false, keepStderr: true });

    kickHelper({ projectId: PROJECT, serverUrl: 'https://s', mycoHome, reason: 'capture', spawn: noSpawn });
    await helper();
    expect(rig.rows('events')).toBe(0);
    expect(recalled).toBe(false);
    for (const reason of ['turn-end', 'session-end'] as const) {
      kickHelper({ projectId: PROJECT, serverUrl: 'https://s', mycoHome, reason, spawn: noSpawn });
      expect(fs.existsSync(helperPaths(PROJECT, mycoHome, 'https://s').probe)).toBe(true);
    }
    await helper();
    expect(rig.rows('events')).toBe(1);
    expect(recalled).toBe(true);
    expect(spool.readLatch()).toBeNull();
  });

  it('keeps what a full database refuses, names why, and sends it once there is room, with no hook to ask for it', async () => {
    const rig = await memberRig();
    registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId: PROJECT, expiresAt: rig.expiresAt, serverUrl: 'https://s' });
    const spool = new MemberSpool({ projectId: PROJECT, serverUrl: 'https://s' }, { mycoHome });
    const ctx = { agent: 'claude-code', sessionId: 'sess-full', stage: spool.stagerFor('sess-full'), version: 't' };
    for (let i = 0; i < 40; i++) spool.captureAs({}).append('sess-full', promptEvent(ctx, { promptId: mintId(), text: 'x'.repeat(8_000) }));
    rig.env.sqlite.run('VACUUM');
    const { page_count: pages } = rig.env.sqlite.query('PRAGMA page_count').get() as { page_count: number };
    rig.env.sqlite.run(`PRAGMA max_page_count = ${pages}`);
    const start = Date.now();
    const clock = fakeTime(start);
    const { serverEnv } = rig.env;
    const env = { ...serverEnv, platform: { ...serverEnv.platform, classifyError: classifySqliteError } };
    const selfHosted = createServer({ now: Date.now, sourceOf: () => '192.0.2.1', fetchImpl: () => { throw new Error('no outbound request'); } });
    const send = (input: string | URL | Request, init?: RequestInit) => selfHosted.handleRequest(new Request(input, init), env);
    let holds: unknown;
    // Each helper past its deadline starts its successor, as the detached one would; nothing else starts any.
    let helpers = 1;
    while (helpers > 0 && clock.now() < start + 3_600_000) {
      helpers -= 1;
      await runHelperVerb(['--project', PROJECT, '--server', 'https://s', '--home', mycoHome], {
        ...clock, fetch: send, keepStderr: true, spawn: () => { helpers += 1; return { started: true }; },
      });
      if (holds === undefined && clock.now() > start + 600_000) {
        holds = { depth: spool.depth('sess-full'), hold: spool.readLatch()?.hold };
        rig.env.sqlite.run('PRAGMA max_page_count = 1000000');
      }
    }
    expect(holds).toEqual({ depth: 40, hold: 'store_size' });
    expect({ depth: spool.depth('sess-full'), stored: rig.rows('events'), latch: spool.readLatch() }).toEqual({ depth: 0, stored: 40, latch: null });
  });
});

describe('a kick whose helper cannot outlive it', () => {
  it('is logged and answered so the caller ships inline: a start refused, or one held in the caller\'s Job Object', () => {
    const outcomes: KickOutcome[] = [
      kickHelper({ projectId: PROJECT, serverUrl: 'https://s', mycoHome, spawn: () => ({ started: false }) }),
      kickHelper({ projectId: PROJECT, serverUrl: 'https://s', mycoHome, spawn: () => ({ started: true, pid: process.pid, contained: true }) }),
    ];
    expect(outcomes).toEqual([{ kind: 'failed' }, { kind: 'started', contained: true }]);
    expect(outcomes.map(shipsInline)).toEqual([true, true]);
    expect(([
      { kind: 'running', contained: false }, { kind: 'starting', contained: false }, { kind: 'started', contained: false },
    ] as KickOutcome[]).map(shipsInline)).toEqual([false, false, false]);
    const log = fs.readFileSync(helperLogPath(mycoHome), 'utf-8');
    expect(log).toContain(`${PROJECT} [myco] helper: kick (capture) could not start a helper; the caller ships inline`);
    expect(log).toContain(`${PROJECT} [myco] helper: kick (capture) started a helper inside the caller's Job Object`);
  });
});

describe('the sweep a helper ends with', () => {
  it('kicks every other project holding undelivered work, once a sweep interval, and none with nothing waiting or latched offline', async () => {
    const rig = await memberRig();
    const roots = ['a', 'b', 'c', 'd'].map((name) => fs.mkdtempSync(path.join(mycoHome, `root-${name}-`)));
    for (const [i, projectId] of ['proj_1', 'proj_2', 'proj_3', 'proj_4'].entries()) {
      registerTestMember({ mycoHome, token: rig.token, tokenId: rig.tokenId, projectId, expiresAt: rig.expiresAt, serverUrl: 'https://s', root: roots[i] });
    }
    // proj_2's last turn never reached the Deployment; proj_3 holds nothing.
    const waiting = new MemberSpool({ projectId: 'proj_2', serverUrl: 'https://s' }, { mycoHome });
    waiting.captureAs({}).append('sess-left', promptEvent({ agent: 'claude-code', sessionId: 'sess-left', stage: waiting.stagerFor('sess-left') }, { promptId: mintId(), text: 'the last turn' }));
    fs.mkdirSync(new MemberSpool({ projectId: 'proj_3', serverUrl: 'https://s' }, { mycoHome }).dir, { recursive: true });
    const starts: string[][] = [];
    // proj_4 holds work too, but its Deployment is latched offline for the next hour: its own probe decides when it dials.
    const latched = new MemberSpool({ projectId: 'proj_4', serverUrl: 'https://s' }, { mycoHome });
    latched.captureAs({}).append('sess-latched', promptEvent({ agent: 'claude-code', sessionId: 'sess-latched', stage: latched.stagerFor('sess-latched') }, { promptId: mintId(), text: 'offline' }));
    const spawn: DetachedSpawn = (_command, args) => { starts.push([...args]); return { started: false }; };
    const clock = fakeTime(Date.now());
    latched.markOffline(clock.now(), {}, 3_600_000);
    const helperOf = () => runHelperVerb(['--project', 'proj_1', '--server', 'https://s', '--home', mycoHome], { keepStderr: true, now: clock.now, sleep: clock.sleep, lingerMs: 0, spawn, pass: async () => {} });

    await helperOf();
    expect(starts.map((args) => args[args.indexOf('--project') + 1])).toEqual(['proj_2']);
    // The next hook moments later starts no second helper for it; one past the interval does.
    await helperOf();
    expect(starts).toHaveLength(1);
    clock.advance(SWEEP_INTERVAL_MS + 1);
    await helperOf();
    expect(starts.map((args) => args[args.indexOf('--project') + 1])).toEqual(['proj_2', 'proj_2']);
  });
});
