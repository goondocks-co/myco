import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
/**
 * `myco runner register` — what a person sees and what lands on disk.
 *
 * The runner bearer is minted here and written to the pending record before the
 * Deployment hears of it; the Deployment's approval is the commit; a poll reply
 * lost after approval is recovered by presenting the bearer to the contact route.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '@myco/cli/runner.js';
import { RunnerRecordError, readRunnerRecord, recordRunnerContact, runnerDir, runnerRecordPath, stagePending, withRunnerLock, publishRunnerRecord, RUNNER_RECORD_VERSION } from '@myco/runner/runner-registry.js';

const SERVER = 'https://myco.example.com';
const DEVICE = MYCO_TOKENS.registration.format('d'.repeat(43));
const CODE = 'BCDF-2345';
const START = { device_code: DEVICE, user_code: CODE, expires_in: 600, interval: 5 };
const BEARER = /^mycorun_[A-Za-z0-9_-]{43}$/;
const NAME = 'box-1';
const OLD_BEARER = `mycorun_${'o'.repeat(43)}`;
const NOW = 1_800_000_000_000;

interface Call { path: string; body: Record<string, unknown>; authorization: string | null }

describe('myco runner register', () => {
  let home: string;
  let out: string[];
  let err: string[];
  let calls: Call[];

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-runner-register-'));
    out = [];
    err = [];
    calls = [];
  });
  afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

  const serverRoutes = (handler: (call: Call) => Response | Promise<Response>): typeof fetch =>
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const call = { path: new URL(request.url).pathname, body: await request.json() as Record<string, unknown>, authorization: request.headers.get('authorization') };
      calls.push(call);
      return handler(call);
    }) as typeof fetch;

  const deps = (fetchImpl: typeof fetch) => ({
    fetch: fetchImpl, mycoHome: home, machineId: 'machine_box', hostname: () => 'box.local', os: () => 'linux',
    now: () => NOW, sleep: async () => {}, stdout: (l: string) => out.push(l), stderr: (l: string) => err.push(l),
  });
  const registered = (candidate: string) => Response.json({ registered: true, runnerId: 'run_1', name: NAME, deploymentId: 'dep_1' }, { headers: { 'x-candidate': candidate } });
  const contactAnswer = Response.json({
    persisted: true, runner: { id: 'run_1', name: NAME, state: 'enabled', deploymentId: 'dep_1' },
    credential: { id: 'rc_1', expiresAt: NOW + 7 * 86_400_000, refreshAfter: NOW + 5 * 86_400_000 }, heartbeatMs: 30_000, pollIdleMs: 2_000,
  });
  const callsTo = (route: string): Call[] => calls.filter((c) => c.path === route);

  it('prints the link, the code and the runner name, then publishes the record once approved', async () => {
    let polls = 0;
    const fetchImpl = serverRoutes((call) => {
      if (call.path === '/auth/runner/start') return Response.json(START);
      polls += 1;
      return polls === 1 ? Response.json({ error: 'authorization_pending' }, { status: 400 }) : registered(String(callsTo('/auth/runner/start')[0]!.body.candidate));
    });
    expect(await run(['register', 'myco.example.com', '--name', NAME], deps(fetchImpl))).toBe(true);

    const start = callsTo('/auth/runner/start')[0]!.body;
    expect(start).toMatchObject({ name: NAME, machineId: 'machine_box', machineName: 'box', os: 'linux' });
    expect(start.candidate).toMatch(BEARER);
    expect(callsTo('/auth/runner/poll')[0]!.body).toEqual({ device_code: DEVICE });

    const text = out.join('\n');
    expect(text).toContain(`Open ${SERVER}/device?code=${encodeURIComponent(CODE)}`);
    expect(text).toContain(`Code: ${CODE}`);
    expect(text).toContain(`Register a runner named ${NAME}`);
    expect(text).toContain(`myco runner run --server ${SERVER}`);
    expect(text).not.toContain(String(start.candidate));
    expect(text).not.toContain(DEVICE);

    const record = readRunnerRecord(SERVER, home)!;
    expect(record).toMatchObject({ version: RUNNER_RECORD_VERSION, serverUrl: SERVER, runnerId: 'run_1', name: NAME, deploymentId: 'dep_1', token: start.candidate });
    expect(record.pending).toBeUndefined();
    expect(fs.statSync(runnerRecordPath(SERVER, home)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(runnerDir(SERVER, home)).mode & 0o777).toBe(0o700);

    const other = 'https://other.invalid';
    fs.mkdirSync(runnerDir(other, home), { recursive: true });
    fs.copyFileSync(runnerRecordPath(SERVER, home), runnerRecordPath(other, home));
    expect(() => readRunnerRecord(other, home)).toThrow(RunnerRecordError);
  });

  it('recovers a poll reply lost after approval by presenting the candidate to /runners/contact', async () => {
    const fetchImpl = serverRoutes((call) => {
      if (call.path === '/auth/runner/start') return Response.json(START);
      if (call.path === '/auth/runner/poll') throw new TypeError('connection lost');
      return contactAnswer.clone();
    });
    expect(await run(['register', SERVER, '--name', NAME], deps(fetchImpl))).toBe(true);
    const candidate = String(callsTo('/auth/runner/start')[0]!.body.candidate);
    const contact = callsTo('/runners/contact');
    expect(contact).toHaveLength(1);
    expect(contact[0]!.authorization).toBe(`Bearer ${candidate}`);
    const record = readRunnerRecord(SERVER, home)!;
    expect(record).toMatchObject({ runnerId: 'run_1', name: NAME, token: candidate, tokenId: 'rc_1', refreshAfter: NOW + 5 * 86_400_000 });
    expect(record.pending).toBeUndefined();
  });

  it('refuses plain http to a host that is not loopback, before any request', async () => {
    const fetchImpl = serverRoutes(() => Response.json(START));
    expect(await run(['register', 'http://myco.example.com'], deps(fetchImpl))).toBe(false);
    expect(err.join('\n')).toContain('https');
    expect(calls).toEqual([]);
    expect(fs.existsSync(path.join(home, 'runner'))).toBe(false);
  });

  it('refuses to register over a runner it already holds, naming it', async () => {
    await withRunnerLock(SERVER, (lock) => publishRunnerRecord(lock, { version: RUNNER_RECORD_VERSION, serverUrl: SERVER, name: 'earlier', runnerId: 'run_0', token: OLD_BEARER }), home);
    const fetchImpl = serverRoutes(() => Response.json(START));
    expect(await run(['register', SERVER], deps(fetchImpl))).toBe(false);
    expect(err.join('\n')).toContain('already registered');
    expect(err.join('\n')).toContain('earlier');
    expect(calls).toEqual([]);
    expect(readRunnerRecord(SERVER, home)!.token).toBe(OLD_BEARER);
  });

  describe('--replace keeps the acknowledged credential until the replacement commits', () => {
    const acknowledged = () => withRunnerLock(SERVER, (lock) => publishRunnerRecord(lock, {
      version: RUNNER_RECORD_VERSION, serverUrl: SERVER, name: 'earlier', deploymentId: 'dep_0', runnerId: 'run_0', token: OLD_BEARER,
    }), home);

    it('holds both while the approval is outstanding, so an interruption leaves a usable credential, and asks for the name the dashboard gave it', async () => {
      await acknowledged();
      await recordRunnerContact(SERVER, { runnerId: 'run_0', deploymentId: 'dep_0', name: 'renamed' }, 1, home);
      let during: ReturnType<typeof readRunnerRecord> = null;
      const fetchImpl = serverRoutes((call) => {
        if (call.path === '/auth/runner/start') return Response.json(START);
        during = readRunnerRecord(SERVER, home);
        return registered(String(callsTo('/auth/runner/start')[0]!.body.candidate));
      });
      expect(await run(['register', SERVER, '--replace'], deps(fetchImpl))).toBe(true);
      expect(during).toMatchObject({ token: OLD_BEARER, pending: { kind: 'register', name: 'renamed', deviceCode: DEVICE } });
      const candidate = String(callsTo('/auth/runner/start')[0]!.body.candidate);
      expect(readRunnerRecord(SERVER, home)).toMatchObject({ token: candidate, runnerId: 'run_1', name: NAME });
      expect(readRunnerRecord(SERVER, home)!.pending).toBeUndefined();
      expect(callsTo('/auth/runner/start')[0]!.body).toMatchObject({ replace: true, runnerId: 'run_0', name: 'renamed' });
      expect(out.join('\n')).toContain('replace registration for renamed');
      expect(out.join('\n')).toContain('keeps the same machine and history');
    });

    it('retains the pending candidate and the explicitly requested name when its outcome is unknown', async () => {
      await acknowledged();
      const candidate = `mycorun_${'p'.repeat(43)}`;
      await withRunnerLock(SERVER, lock => stagePending(lock, {
        kind: 'register', replace: true, name: 'earlier', candidate, startedAt: NOW - 1000,
        deviceCode: DEVICE, userCode: CODE, deviceExpiresAt: NOW + 300_000, pollIntervalSeconds: 5,
      }, 'earlier'), home);
      const offline = serverRoutes(() => { throw new TypeError('offline'); });
      expect(await run(['register', SERVER, '--name', 'renamed', '--replace'], deps(offline))).toBe(false);
      expect(calls.map(call => call.path)).toEqual(['/runners/contact']);
      expect(err.join('\n')).toContain('--name renamed --replace again');
      expect(readRunnerRecord(SERVER, home)).toMatchObject({ runnerId: 'run_0', token: OLD_BEARER, pending: { candidate } });
    });
  });
});
