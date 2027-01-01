import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { profileWorkerServer } from '../helpers/profile-worker-server.js';
/**
 * The lease a worker holds, as the worker keeps it (#1424).
 *
 * The Deployment here is hand-written, so a test decides exactly when an answer
 * lands and what it says: after a sleep, never, or after the run it renewed has
 * ended. The harness is the stub on PATH from `tests/helpers/stub-profile-harness.ts`,
 * held open until the test releases it. The worker's clock and the Deployment's
 * are separate, and a sleep moves both, as it does between two real machines.
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorker, type WorkerOutcome } from '@myco/runner/loop.js';
import { listingOnly, withRunMcp } from '../helpers/run-mcp-fetch.ts';
import { stubProfileHarness, PROFILE_STUB_DETECTED, PROFILE_STUB_HARNESS, STUB_PROFILE } from '../helpers/stub-profile-harness.ts';

const SERVER_URL = 'https://deployment.example';
const LEASE_MS = 90_000;
const HEARTBEAT_MS = 100;
const ATTEMPT = 'mt_attempt_1';

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

async function until(what: string, pred: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await wait(20);
  }
}

type Handler = (body: Record<string, unknown>, signal: AbortSignal | undefined) => Promise<Response> | Response;

/**
 * A worker against a hand-written Deployment. `lease` and `claim` replace the
 * default answers; `skewMs` sets the worker's clock that far ahead of the
 * Deployment's.
 */
function rig(options: { skewMs?: number; lease?: Handler; claim?: Handler; end?: Handler; once?: boolean; keepAwake?: () => () => void } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'myco-lease-clock-'));
  const release = join(dir, 'release');
  const spawned = join(dir, 'spawned');
  expect(stubProfileHarness({ holdUntil: release, spawnedFile: spawned })).toEqual(PROFILE_STUB_DETECTED);
  let offset = 0;
  const serverClock = (): number => Date.now() + offset;
  const workerClock = (): number => serverClock() + (options.skewMs ?? 0);
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  const lines: string[] = [];
  let claimed = false;

  const run = { projectId: 'proj_1', id: 'run_1', task: 'title-summary', instruction: 'do it', instructions: null, harness: PROFILE_STUB_HARNESS, runToken: MYCO_TOKENS.run.format('tok_run'.padEnd(43, 'x')), credentialEnv: {}, profile: STUB_PROFILE, timeoutSeconds: 600, attemptId: ATTEMPT };
  const defaultClaim: Handler = () => {
    if (claimed) return Response.json({ persisted: true, claimed: false, reason: 'no_work', pollAfterMs: 50 });
    claimed = true;
    return Response.json({ persisted: true, claimed: true, heartbeatMs: HEARTBEAT_MS, leaseMs: LEASE_MS, run: { ...run, leaseExpiresAt: serverClock() + LEASE_MS } });
  };
  const defaultLease: Handler = () => Response.json({ persisted: true, held: true, expiresAt: serverClock() + LEASE_MS, leaseMs: LEASE_MS });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    sent.push({ path, body });
    const signal = init?.signal ?? undefined;
    const answer = path === '/worker/claim' ? (options.claim ?? defaultClaim)(body, signal)
      : path === '/worker/lease' ? (options.lease ?? defaultLease)(body, signal)
        : options.end !== undefined ? options.end(body, signal) : Response.json({ persisted: true, ended: true, status: body.status });
    const response = await answer;
    response.headers.set('x-myco-protocol', '1');
    return response;
  }) as unknown as typeof fetch;

  const stopping = new AbortController();
  const start = (): Promise<WorkerOutcome> => withRunMcp(SERVER_URL, (request) => listingOnly(request), () => runWorker({
    serverUrl: SERVER_URL, token: 'x'.repeat(43), lockDir: null,
    runRoot: mkdtempSync(join(tmpdir(), 'myco-lease-clock-runs-')),
    only: [PROFILE_STUB_HARNESS], once: options.once ?? true, pollIdleMs: 50,
    log: (line) => { lines.push(line); }, fetchImpl: profileWorkerServer(fetchImpl), signal: stopping.signal, clock: workerClock, keepAwake: options.keepAwake,
  }));
  return {
    sent, lines, start, stopping, run,
    /** Both machines sleep for `ms`: both clocks jump, and nothing on the worker's machine runs meanwhile. */
    sleep: (ms: number) => { offset += ms; },
    release: () => { if (!existsSync(release)) writeFileSync(release, ''); },
    spawned: () => (existsSync(spawned) ? readFileSync(spawned, 'utf8').trim().split('\n').length : 0),
    ended: () => sent.filter((s) => s.path === '/worker/end'),
    report: () => lines.join('\n'),
  };
}

describe('the lease a worker holds', () => {
  it('starts no harness and reports nothing for a claim whose answer lands after its lease ran out', async () => {
    let r: ReturnType<typeof rig>;
    let answered = false;
    r = rig({
      claim: () => {
        if (answered) return Response.json({ persisted: true, claimed: false, reason: 'no_work', pollAfterMs: 50 });
        answered = true;
        // The machine slept with the claim in flight; its answer lands after the lease the claim won ran out.
        r.sleep(LEASE_MS + 30_000);
        return Response.json({ persisted: true, claimed: true, heartbeatMs: HEARTBEAT_MS, leaseMs: LEASE_MS, run: { projectId: 'proj_1', id: 'run_1', task: 'title-summary', instruction: 'do it', instructions: null, harness: PROFILE_STUB_HARNESS, runToken: MYCO_TOKENS.run.format('tok_run'.padEnd(43, 'x')), credentialEnv: {}, profile: STUB_PROFILE, timeoutSeconds: 60, attemptId: ATTEMPT } });
      },
    });
    try {
      expect(await r.start()).toEqual({ driven: 1, refused: null });
      expect({ spawned: r.spawned(), ended: r.ended(), said: r.lines.some((l) => l.includes('lapsed before its harness started')) }, r.report())
        .toEqual({ spawned: 0, ended: [], said: true });
    } finally { r.release(); r.stopping.abort(); }
  });

  it('gives up each renewal a Deployment never answers within one heartbeat, and keeps driving', async () => {
    const renewals: Array<{ at: number; abandonedAt: number | null }> = [];
    const r = rig({
      lease: (_body, signal) => {
        const renewal = { at: Date.now(), abandonedAt: null as number | null };
        renewals.push(renewal);
        return new Promise<Response>((_, reject) => {
          signal?.addEventListener('abort', () => { renewal.abandonedAt = Date.now(); reject(signal.reason); }, { once: true });
        });
      },
    });
    try {
      const outcome = r.start();
      await until('several renewals', () => renewals.length >= 6);
      const due = renewals.slice(0, -2);
      expect(due.every((x) => x.abandonedAt !== null && x.abandonedAt - x.at <= HEARTBEAT_MS * 5), JSON.stringify(due)).toBe(true);
      r.release();
      expect(await outcome).toEqual({ driven: 1, refused: null });
      expect(r.ended().map((s) => s.body.status)).toEqual(['completed']);
      expect(r.lines.filter((l) => l.includes('cannot renew'))).toHaveLength(1);
    } finally { r.release(); r.stopping.abort(); }
  });

  it('counts a renewal from when it was sent, so an answer held up past a sleep does not stretch the lease', async () => {
    let renewals = 0;
    const held: Array<() => void> = [];
    let r: ReturnType<typeof rig>;
    r = rig({
      lease: () => {
        renewals += 1;
        if (renewals < 4) return Response.json({ persisted: true, held: true, expiresAt: 0, leaseMs: LEASE_MS });
        // From the fourth on, answers are held, as a machine that slept holds whatever its socket received.
        return new Promise<Response>((resolve) => {
          held.push(() => { resolve(Response.json({ persisted: true, held: true, expiresAt: 0, leaseMs: LEASE_MS })); });
        });
      },
    });
    try {
      const outcome = r.start();
      await until('a renewal whose answer is held', () => held.length >= 1);
      // The machine sleeps past the lease every renewal so far was sent for,
      // and the held answers land the moment it wakes.
      r.sleep(LEASE_MS + 30_000);
      for (const answer of held) answer();
      await until('the worker to stop the harness', () => r.lines.some((l) => l.includes('slept past')), 3_000)
        .catch((error: Error) => { throw new Error(`${error.message}\n${r.report()}`); });
      expect(await outcome).toEqual({ driven: 1, refused: null });
      expect(r.ended()).toEqual([]);
    } finally { r.release(); r.stopping.abort(); }
  });
});
