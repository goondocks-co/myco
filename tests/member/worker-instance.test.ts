import { EXECUTION_PROFILE_FEATURE } from '@goondocks/myco-shared/execution-profile';
import { FEATURES_HEADER } from '@goondocks/myco-shared/member-protocol';
import { profileWorkerServer } from '../helpers/profile-worker-server.js';
/**
 * One worker per Deployment per machine, and a worker that outlives its credential's rotation.
 *
 * The login service, a worker started by hand and the native server's own
 * worker can all be pointed at one Deployment. Only one of them claims; the
 * others wait and take over when it stops. A worker left running for days reads
 * its credential from the membership before each request, so a rotation the
 * hooks perform underneath it does not end its attachment.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { holdWorkerInstance, workerHolder } from '@myco/runner/instance.js';
import { executableIdentity, sameProgram } from '@myco/runner/program.js';
import { runWorker, type WorkerOptions } from '@myco/runner/loop.js';

const URL_ = 'https://myco.example';

let scratch: string;
let lockDir: string;
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-worker-instance-'));
  lockDir = path.join(scratch, 'locks');
});
afterEach(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

const idle = (): Response => new Response(JSON.stringify({ persisted: true, claimed: false, reason: 'no_work', pollAfterMs: 5 }), { status: 200 });

function options(over: Partial<WorkerOptions> & { signal: AbortSignal }): WorkerOptions {
  const configured: WorkerOptions = {
    serverUrl: URL_, token: 'tok', lockDir, runRoot: path.join(scratch, 'runs'), only: ['no-such-harness'],
    pollIdleMs: 5, log: () => {}, fetchImpl: (async () => idle()) as unknown as typeof fetch, ...over,
  };
  return { ...configured, fetchImpl: profileWorkerServer(configured.fetchImpl!) };
}

const until = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !condition(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  if (!condition()) throw new Error('condition never held');
};

describe('a second worker for the same Deployment', () => {
  it('claims nothing while the first holds the Deployment, and takes over when it stops', async () => {
    const first = holdWorkerInstance(lockDir, [URL_]);
    if (!first.held) throw new Error('the lock should be free');
    const lines: string[] = [];
    let claims = 0;
    const stopping = new AbortController();
    const second = runWorker(options({
      signal: stopping.signal,
      log: (line) => { lines.push(line); },
      fetchImpl: (async () => { claims += 1; return idle(); }) as unknown as typeof fetch,
    }));

    await until(() => lines.some((l) => l.includes('another worker on this machine')));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(claims).toBe(0);
    expect(lines.filter((l) => l.includes('another worker on this machine'))).toHaveLength(1);

    first.release();
    await until(() => claims > 0);
    expect(lines).toContain('the other worker stopped; this one serves the Deployment now');
    expect(workerHolder(lockDir, URL_)?.pid).toBe(process.pid);

    stopping.abort();
    expect(await second).toEqual({ driven: 0, refused: null });
    // Stopping releases the Deployment for whoever comes next.
    expect(holdWorkerInstance(lockDir, [URL_]).held).toBe(true);
  });

  it('claims nothing from an address that answers as another Deployment, or names none', async () => {
    const claimed: unknown[] = [];
    for (const deploymentId of ['dep-expected', 'dep-other', undefined]) {
      const stopping = new AbortController();
      // Past the fake server `options` puts in front, which answers every contact by itself.
      const result = await runWorker({ ...options({ signal: stopping.signal }), deploymentId: 'dep-expected', fetchImpl: (async (input: RequestInfo | URL) => {
        if (new URL(String(input)).pathname === '/runners/contact') return Response.json({ persisted: true, deploymentId }, { headers: { [FEATURES_HEADER]: EXECUTION_PROFILE_FEATURE } });
        claimed.push(deploymentId); stopping.abort(); return idle();
      }) as typeof fetch });
      expect(result.refused).toBe(deploymentId === 'dep-expected' ? null : 'unauthorized');
    }
    expect(claimed).toEqual(['dep-expected']);
  });

  it('two runners through different origins never claim together', async () => {
    const a = new AbortController(), b = new AbortController();
    const claims = [0, 0];
    const logs: string[] = [];
    const send = (index: number): typeof fetch => (async (input: RequestInfo | URL) => {
      if (new URL(String(input)).pathname === '/runners/contact') return Response.json({ persisted: true, deploymentId: 'dep-shared' }, { headers: { [FEATURES_HEADER]: EXECUTION_PROFILE_FEATURE } });
      claims[index]! += 1;
      return idle();
    }) as typeof fetch;
    const first = runWorker({ ...options({ signal: a.signal }), deploymentId: 'dep-shared', fetchImpl: send(0) });
    let second: Promise<unknown> | undefined;
    try {
      await until(() => claims[0]! > 0);
      second = runWorker({ ...options({ signal: b.signal, serverUrl: 'https://alias.example', deploymentId: 'dep-shared', log: (line) => logs.push(line) }), fetchImpl: send(1) });
      await until(() => logs.some((line) => line.includes('another worker on this machine')) || claims[1]! > 0);
      expect(claims[1]).toBe(0);
      a.abort(); await first;
      await until(() => claims[1]! > 0);
      b.abort(); await second;
    } finally { a.abort(); b.abort(); await first; await second; }
  });
});

describe('the credential a worker presents', () => {
  const bearerOf = (init?: RequestInit): string => new Headers(init?.headers).get('authorization') ?? '';

  it('is read from the runner record before every request, so a rotation reaches a running worker', async () => {
    let current = 'tok-one';
    const seen: string[] = [];
    const stopping = new AbortController();
    const running = runWorker(options({
      signal: stopping.signal,
      token: () => current,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        seen.push(bearerOf(init));
        if (seen.length === 2) current = 'tok-two';
        if (seen.length >= 4) stopping.abort();
        return idle();
      }) as unknown as typeof fetch,
    }));
    await running;
    expect(seen.slice(0, 2)).toEqual(['Bearer tok-one', 'Bearer tok-one']);
    expect(seen.slice(2)).toEqual(['Bearer tok-two', 'Bearer tok-two']);
  });

  it('retries once with the successor when the predecessor it just read is refused', async () => {
    let current = 'tok-old';
    const seen: string[] = [];
    const stopping = new AbortController();
    const outcome = await runWorker(options({
      signal: stopping.signal,
      token: () => current,
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        seen.push(bearerOf(init));
        if (bearerOf(init) === 'Bearer tok-old') { current = 'tok-new'; return new Response('', { status: 401 }); }
        stopping.abort();
        return idle();
      }) as unknown as typeof fetch,
    }));
    expect(seen).toEqual(['Bearer tok-old', 'Bearer tok-new']);
    expect(outcome.refused).toBeNull();
  });
});

describe('a worker whose program is replaced on disk', () => {
  it('stops before its next claim, so its service starts the new program', async () => {
    let current = true;
    let claims = 0;
    const stopping = new AbortController();
    const outcome = await runWorker(options({
      signal: stopping.signal,
      stillCurrent: () => current,
      fetchImpl: (async () => { claims += 1; if (claims === 2) current = false; return idle(); }) as unknown as typeof fetch,
    }));
    expect(outcome).toEqual({ driven: 0, refused: null, replaced: true });
    expect(claims).toBe(2);
  });

  it('stays on its program while the replacement does not run, and judges each replacement once', () => {
    const program = path.join(scratch, 'myco');
    fs.writeFileSync(program, 'one');
    const probed: string[] = [];
    const said: string[] = [];
    let runs = false;
    const same = sameProgram(program, executableIdentity, (file) => {
      probed.push(fs.readFileSync(file, 'utf8'));
      return runs ? { runs: true } : { runs: false, detail: 'ended by SIGKILL' };
    }, (line) => { said.push(line); });
    fs.writeFileSync(program, 'partial');
    expect(same()).toBe(true);
    expect(same()).toBe(true);
    expect(probed).toEqual(['partial']);
    expect(said).toEqual(['the myco program on disk changed, and the new one does not run (ended by SIGKILL); staying on this one']);
    runs = true;
    fs.writeFileSync(program, 'complete program');
    expect(same()).toBe(false);
    expect(probed).toEqual(['partial', 'complete program']);
  });
});
