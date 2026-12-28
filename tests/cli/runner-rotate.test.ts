/**
 * Runner credential rotation: the successor is written to the record before it
 * is sent, a lost reply is retried with the same candidate, and one process at a
 * time sends.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '@myco/cli/runner.js';
import { publishRunnerRecord, readRunnerRecord, RUNNER_RECORD_VERSION, withRunnerLock, type RunnerRecord } from '@myco/runner/runner-registry.js';
import { rotateRunnerCredential, runnerRenewer } from '@myco/runner/runner-rotation.js';

const SERVER = 'https://myco.example.com';
const NOW = 1_800_000_000_000;
const DAY_MS = 86_400_000;
const FIRST = `mycorun_${'a'.repeat(43)}`;

interface Call { body: { candidate?: string }; authorization: string | null }

describe('runner credential rotation', () => {
  let home: string;
  let calls: Call[];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-runner-rotate-'));
    calls = [];
  });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  const seed = async (over: Partial<RunnerRecord> = {}): Promise<void> => {
    fs.rmSync(path.join(home, 'runner'), { recursive: true, force: true });
    const record: RunnerRecord = {
      version: RUNNER_RECORD_VERSION, serverUrl: SERVER, name: 'box', runnerId: 'run_1', deploymentId: 'dep_1', token: FIRST, tokenId: 'rc_0',
      tokenExpiresAt: NOW + DAY_MS, refreshAfter: NOW - 1000, ...over,
    };
    await withRunnerLock(SERVER, (lock) => publishRunnerRecord(lock, record), home);
  };
  const rotatingFetch = (handler: (call: Call) => Response | Promise<Response>): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(new URL(request.url).pathname).toBe('/runners/rotate');
      const call = { body: await request.json() as Call['body'], authorization: request.headers.get('authorization') };
      calls.push(call);
      return handler(call);
    }) as typeof fetch;
  const rotated = (n: number): Response => Response.json({ persisted: true, rotated: true, credentialId: `rc_${n}`, expiresAt: NOW + 7 * DAY_MS, refreshAfter: NOW + 5 * DAY_MS });
  const opts = (fetchImpl: typeof fetch, extra = {}) => ({ mycoHome: home, fetch: fetchImpl, now: () => NOW, ...extra });

  const DEVICE = `mycoregister_${'d'.repeat(43)}`;
  for (const [says, answer, status] of [
    ['is still open', () => Response.json({ error: 'authorization_pending' }, { status: 400 }), 'not-due'],
    ['is asked after too often', () => Response.json({ error: 'slow_down', interval: 10 }, { status: 400 }), 'not-due'],
    ['cannot be reached', () => { throw new Error('offline'); }, 'retry'],
    ['is not what answers', () => Response.json({ status: 'blocked' }), 'retry'],
  ] as const) it(`keeps a replacement registration this machine's clock calls over where the server ${says}, and does not ask again at once`, async () => {
    const staged = { kind: 'register' as const, candidate: `mycorun_${'r'.repeat(43)}`, name: 'next', replace: true, startedAt: NOW - DAY_MS, deviceExpiresAt: NOW - 1, deviceCode: DEVICE };
    await seed({ pending: staged });
    const asked: unknown[] = [];
    let approved = false;
    const renew = runnerRenewer(SERVER, opts((async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const route = new URL(request.url).pathname;
      if (route === '/runners/contact') return approved ? Response.json({ persisted: true, runner: { id: 'run_1', name: 'next', deploymentId: 'dep_1' }, credential: { id: 'rc_9', expiresAt: NOW + 7 * DAY_MS, refreshAfter: NOW + 5 * DAY_MS } })
        : Response.json({ error: 'unauthorized' }, { status: 401 });
      asked.push([route, await request.json()]);
      return answer();
    }) as typeof fetch));
    expect(await renew(false)).toBe(status);
    expect(await renew(false)).toBe('not-due');
    expect(asked).toEqual([['/auth/runner/poll', { device_code: DEVICE }]]);
    // A runner the server has just refused keeps waiting for the replacement, and asks after the registration no more
    // often for it: each question sooner than its turn slows the approval down for whoever waits on it.
    expect([await renew(true), await renew(true)]).toEqual(['retry', 'retry']);
    expect(asked).toHaveLength(1);
    expect(readRunnerRecord(SERVER, home)).toMatchObject({ token: FIRST, pending: staged });
    // The approval is taken up at the next request, without waiting for that turn.
    approved = true;
    expect(await renew(true)).toBe('refreshed');
    expect(readRunnerRecord(SERVER, home)).toMatchObject({ token: staged.candidate, runnerId: 'run_1' });
  });

  it('retries a lost reply with the same candidate, then swaps', async () => {
    await seed();
    let attempt = 0;
    const fetchImpl = rotatingFetch(() => {
      attempt += 1;
      if (attempt === 1) throw new TypeError('connection lost');
      return rotated(1);
    });
    const first = await rotateRunnerCredential(SERVER, opts(fetchImpl));
    expect(first.status).toBe('retry');
    const kept = readRunnerRecord(SERVER, home)!;
    expect(kept.token).toBe(FIRST);
    expect(kept.pending).toMatchObject({ kind: 'rotate', candidate: calls[0]!.body.candidate });

    // The window is not open, yet the unconfirmed candidate is still sent.
    await seed({ refreshAfter: NOW + DAY_MS, pending: kept.pending });
    const second = await rotateRunnerCredential(SERVER, opts(fetchImpl));
    expect(second.status).toBe('refreshed');
    expect(calls[1]!.body.candidate).toBe(calls[0]!.body.candidate);
    expect(readRunnerRecord(SERVER, home)).toMatchObject({ token: calls[0]!.body.candidate });
  });

  it('reports lineage_expired as terminal and drops the candidate', async () => {
    await seed();
    const fetchImpl = rotatingFetch(() => Response.json({ persisted: false, code: 'lineage_expired', reason: 'idle too long' }));
    const report = await rotateRunnerCredential(SERVER, opts(fetchImpl));
    expect(report.status).toBe('lineage-expired');
    expect(readRunnerRecord(SERVER, home)!.pending).toBeUndefined();
    const err: string[] = [];
    await seed();
    expect(await run(['rotate'], { fetch: fetchImpl, mycoHome: home, now: () => NOW, stdout: () => {}, stderr: (l) => err.push(l) })).toBe(false);
    expect(err.join('\n')).toContain('--replace');
  });

  it('never prints or logs a bearer', async () => {
    await seed();
    const out: string[] = [];
    const err: string[] = [];
    const fetchImpl = rotatingFetch(() => rotated(1));
    expect(await run(['rotate'], { fetch: fetchImpl, mycoHome: home, now: () => NOW, stdout: (l) => out.push(l), stderr: (l) => err.push(l) })).toBe(true);
    const everything = [...out, ...err].join('\n');
    expect(everything).not.toContain(FIRST);
    expect(everything).not.toContain(calls[0]!.body.candidate!);
  });

  it('sends one candidate when two renewals run at once', async () => {
    await seed();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchImpl = rotatingFetch(async () => { await gate; return rotated(1); });
    const first = rotateRunnerCredential(SERVER, opts(fetchImpl));
    const second = rotateRunnerCredential(SERVER, opts(fetchImpl));
    await Bun.sleep(50);
    release();
    const statuses = [(await first).status, (await second).status].sort();
    expect(statuses).toEqual(['busy', 'refreshed']);
    expect(calls).toHaveLength(1);
  });
});
