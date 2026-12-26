import { afterAll, describe, expect, it, spyOn } from 'bun:test';
import crypto from 'node:crypto';
import { setImmediate as yieldIO } from 'node:timers/promises';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRunnerUpdateController, readRunnerUpdateState, runnerCurrentReleaseProbe, withRunnerUpdateState, RUNNER_DOWNLOAD_TIMEOUT_MS, RUNNER_UPDATE_PROBATION_MS, type RunnerUpdateController, type RunnerUpdateDeps } from '@myco/runner/update.js';
import { SERVED_RELEASE_KEPT_MS } from '@myco/runner/served-release.js';
import { runRunnerUpdateHelper } from '@myco/runner/update-helper.js';
import { newRunnerBearer, publishRunnerRecord, withRunnerLock, RUNNER_RECORD_VERSION } from '@myco/runner/runner-registry.js';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { createBinaryUpdateDeps, stageBinary } from '@myco/upgrade/apply-binary.js';
import { setUpdatePreferences } from '@myco/member/automatic-update-state.js';
import { writeInstallMarker, versionBinaryPath, versionsDir } from '@myco/install/managed-binary.js';
import { renderUnit, servicePaths, type ServiceSpec } from '@myco/server/service.js';
import { runWorker } from '@myco/runner/loop.js';
import { RUNNER_REQUEST_TIMEOUT_MS } from '@myco/runner/request.js';
import { FEATURES_HEADER, MEMBER_PROTOCOL } from '@goondocks/myco-shared/member-protocol';
import { EXECUTION_PROFILE_FEATURE } from '@goondocks/myco-shared/execution-profile';
import { sandboxChildEnv } from '../../scripts/test-environment.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-update-availability-'));
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
const from = '2.0.0-alpha.2', to = '2.0.0-alpha.3', serverUrl = 'https://availability.invalid';
function fixture(name: string, overrides: RunnerUpdateDeps = {}) {
  const home = path.join(root, name), binaryPath = path.join(home, 'bin', 'myco');
  fs.mkdirSync(path.dirname(binaryPath), { recursive: true });
  fs.writeFileSync(binaryPath, `#!/bin/sh\nprintf '%s\\n' '${from}'\n`, { mode: 0o755 });
  writeInstallMarker(home, { channel: 'alpha', source: 'curl', bin: binaryPath });
  const spec: ServiceSpec = { binaryPath, home, pathEnv: '', logDir: home, env: { MYCO_HOME: home },
    unit: { label: 'fixture', unitName: 'fixture', description: 'fixture', args: ['runner', 'run'], logName: 'fixture', restartDelaySeconds: 1 } };
  const time = { now: 1000 }, logs: string[] = [], headers: Headers[] = [];
  const asset = 'myco-darwin-arm64';
  const stage = async () => { const file = versionBinaryPath(home, process.platform, to); fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `#!/bin/sh\ncase "$1" in --version) printf '%s\\n' '${to}' ;; *) exit 23 ;; esac\n`, { mode: 0o755 });
    return { versionDir: path.dirname(file), version: to }; };
  const as = (currentVersion: string, url = serverUrl, more: RunnerUpdateDeps = {}) => createRunnerUpdateController({ home, binaryPath, serverUrl: url, currentVersion, serviceSpec: spec,
    log: line => logs.push(line), deps: { now: () => time.now, random: () => 0, serviceInstalled: () => true,
      targetTriple: () => 'darwin-arm64',
      fetch: (async (_url, init) => { const h = new Headers(init?.headers); headers.push(h);
        return h.has('if-none-match') ? new Response(null, { status: 304 }) : Response.json([{ tag_name: `myco/v${to}`, prerelease: true,
          assets: [{ name: asset, browser_download_url: 'https://fixture.invalid/binary' }, { name: 'SHA256SUMS', browser_download_url: 'https://fixture.invalid/sums' }] }], { headers: { etag: 'fixture-etag' } }); }) as typeof fetch,
      stage,
      probe: () => ({ runs: true }), installGuardian: () => ({ unitFile: 'fixture', loaded: true, running: true, changed: true }), removeGuardian: () => {},
      ...overrides, ...more,
    } });
  return { home, binaryPath, stage, as, controller: as(from), time, logs, headers };
}

async function claimsWork(f: ReturnType<typeof fixture>) {
  const stopping = new AbortController();
  let claims = 0, contacts = 0;
  f.controller.startup();
  await runWorker({ serverUrl, token: 'fixture', lockDir: null, runRoot: path.join(f.home, 'runs'), only: [], signal: stopping.signal,
    pollIdleMs: 1, log: () => {}, contactBody: () => ({ update: f.controller.contactPayload() }),
    onContact: async body => f.controller.onContact(body), onIdle: async () => { const result = await f.controller.idle(); return result === 'continue' ? undefined : result; },
    fetchImpl: (async input => { if (new URL(String(input)).pathname === '/worker/claim') { claims++; stopping.abort(); }
      else if (++contacts > 3) stopping.abort();
      return Response.json({ persisted: true, claimed: false, updateRequest: null }, { headers: { [FEATURES_HEADER]: EXECUTION_PROFILE_FEATURE } }); }) as typeof fetch,
  });
  expect(claims).toBe(1);
}

/** One turn of the runner's own loop against a server that answers `served`: its contact, then its idle step. */
async function turn(f: ReturnType<typeof fixture>, controller: RunnerUpdateController, served: Record<string, unknown>) {
  const stopping = new AbortController();
  let outcome: string | undefined;
  const { refused, serverBehind } = await runWorker({ serverUrl, token: 'fixture', lockDir: null, runRoot: path.join(f.home, 'runs'), only: [], signal: stopping.signal,
    pollIdleMs: 1, log: () => {}, contactBody: () => ({ update: controller.contactPayload() }),
    onContact: async (body, takesWork) => { controller.onContact(body, takesWork); controller.acknowledgeHealthy(takesWork); },
    onIdle: async () => { outcome = await controller.idle(); stopping.abort(); },
    fetchImpl: (async () => Response.json({ persisted: true, schemaVersion: SERVER_SCHEMA_VERSION, updateRequest: null, runner: { deploymentId: 'dep-one' }, ...served }, { status: 'error' in served ? 409 : 200 })) as unknown as typeof fetch });
  if (refused !== null) controller.recordHealthRefusal(refused, serverBehind);
  return outcome;
}

it('checks a request between jobs even after another runner checked for updates', async () => {
  const f = fixture('two-runners');
  f.controller.queueManual({ aheadOfServer: true });
  const other = f.as(from, 'https://other.invalid');
  other.onContact({ release: from });
  expect(await other.idle()).toBe('continue');
  expect(other.statusPayload().lastCheckAt).toBe(f.time.now);
  expect(await f.controller.idle()).toBe('restart');
});

describe('an update asked for on the page while a job runs', () => {
  const asked = { id: 'asked', requestedAt: 1, clearBlock: true }, waits = { id: 'asked', requestedAt: 1 };
  const failed = (f: ReturnType<typeof fixture>) => withRunnerUpdateState(f.home, state => { state.attempts = { [to]: { id: 'one', failures: 1, nextRetryAt: f.time.now + 60_000 } }; });
  for (const { why, version = from, request = asked, before = () => {}, prune, answer } of [
    { why: 'the version it names is not out, whatever its server runs', before: (f: ReturnType<typeof fixture>) => f.controller.onContact({ release: from, target: 'local' }), request: { ...asked, targetVersion: '9.9.9' }, answer: { result: 'refused', reason: 'there is no release 9.9.9 for this machine on the alpha channel' } },
    { why: 'no release is newer', version: to, before: (f: ReturnType<typeof fixture>) => fs.writeFileSync(f.binaryPath, `#!/bin/sh\necho ${to}\n`), answer: { result: 'no_update' } },
    { why: 'the version it names is not out', request: { ...asked, targetVersion: '2.0.0-alpha.9' }, answer: { result: 'refused', toVersion: '2.0.0-alpha.9', reason: 'there is no release 2.0.0-alpha.9 for this machine on the alpha channel' } },
    { why: 'the version it names is older', request: { ...asked, targetVersion: '2.0.0-alpha.1' }, answer: { result: 'refused', toVersion: '2.0.0-alpha.1', reason: `2.0.0-alpha.1 is older than ${from}, which is installed` } },
    { why: 'its server can\'t serve the newer one yet', before: (f: ReturnType<typeof fixture>) => f.controller.onContact({ release: from, target: 'local' }), answer: { result: 'refused', reason: expect.stringContaining('Update the server first') } },
    { why: 'the newer one waits for its next try', request: waits, before: failed, answer: { result: 'refused', reason: expect.stringMatching(/^the last try to install 2\.0\.0-alpha\.3 failed; Myco tries it again after \w+ \d+, \d\d:\d\d UTC$/) } },
    { why: 'the last update is not cleaned up', prune: () => { throw new Error('in use'); }, before: (f: ReturnType<typeof fixture>) => withRunnerUpdateState(f.home, state => { state.cleanup = { failedVersion: to, currentVersion: from, platform: process.platform }; }), answer: { result: 'refused', reason: expect.stringMatching(/^the last update is not cleaned up yet; Myco tries that again after .* UTC \(.*in use/) } },
  ]) it(`lets the job go on where ${why}, and answers the request once it has ended`, async () => {
    const f = fixture(`asked-${why}`, { prune }), controller = f.as(version);
    before(f);
    expect(await controller.asked(request)).toBe(false);
    f.time.now += 1000;
    expect(await controller.idle()).toBe('continue');
    expect(controller.contactPayload().lastResult).toMatchObject({ requestId: 'asked', ...answer });
    expect(readRunnerUpdateState(f.home).requests?.[serverUrl]).toBeUndefined();
  });

  it('stops the job once for each request, and looks again later where the releases could not be read', async () => {
    let offline = true;
    const f = fixture('asked-offline', { fetch: (async () => { if (offline) throw new Error('offline'); return Response.json([{ tag_name: `myco/v${to}`, prerelease: true,
      assets: ['myco-darwin-arm64', 'SHA256SUMS'].map(name => ({ name, browser_download_url: `https://fixture.invalid/${name}` })) }]); }) as unknown as typeof fetch });
    expect(await f.controller.asked(asked)).toBe(false);
    offline = false;
    const later = async (request: object, ms = 5 * 60_000) => { f.time.now += ms; return f.controller.asked(request); };
    expect([await later(asked, 1000), await later(asked), await later(asked), await later({ ...asked, id: 'again', requestedAt: 2 })]).toEqual([false, true, false, true]);
  });
});

describe('a runner and the release its server runs', () => {
  it('goes no further than its server by itself, says so when asked, and follows once the server is updated', async () => {
    const f = fixture('server-behind');
    expect(await turn(f, f.controller, { release: from })).toBe('continue');
    expect(f.controller.statusPayload()).toMatchObject({ lastCheckAt: f.time.now, latestVersion: null });
    await turn(f, f.controller, { release: from, target: 'local', updateRequest: { id: 'asked', requestedAt: 1 } });
    expect(f.controller.statusPayload().lastResult).toMatchObject({ requestId: 'asked', result: 'refused', toVersion: to });
    const { reason } = f.controller.statusPayload().lastResult!;
    expect(reason).toMatch(/^Update the server first: run myco server update --target local on the machine that updates it\./);
    expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
    expect(await turn(f, f.controller, { release: to })).toBe('restart');
    expect(readRunnerUpdateState(f.home).transaction?.toVersion).toBe(to);
  });

  for (const [label, release] of [['is ahead of it', '2.0.0-alpha.9'], ['names no release', undefined], ['is a source build', 'source']]) {
    it(`takes the newest release where its server ${label}`, async () => {
      const f = fixture(`server ${label}`);
      expect(await turn(f, f.controller, { release })).toBe('restart');
      expect(readRunnerUpdateState(f.home).transaction?.toVersion).toBe(to);
    });
  }

  it('follows the oldest of the servers it is registered with', async () => {
    const f = fixture('two-servers');
    const url = 'https://second.invalid', second = f.as(from, url);
    await withRunnerLock(url, lock => publishRunnerRecord(lock, { version: RUNNER_RECORD_VERSION, serverUrl: url, runnerId: 'second', name: 'mini', token: newRunnerBearer() }), f.home);
    f.time.now = 0;
    second.onContact({ release: from });
    expect(await turn(f, f.controller, { release: to })).toBe('continue');
    expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
    second.onContact({ release: to });
    expect(await turn(f, f.controller, { release: to })).toBe('restart');
  });

  it('is not held for good by a server its runner no longer reaches', async () => {
    const f = fixture('gone-server'), url = 'https://gone.invalid';
    await withRunnerLock(url, lock => publishRunnerRecord(lock, { version: RUNNER_RECORD_VERSION, serverUrl: url, runnerId: 'gone', name: 'mini', token: newRunnerBearer(), lastContactAt: f.time.now }), f.home);
    f.as(from, url).onContact({ release: from });
    expect(await turn(f, f.controller, { release: to })).toBe('continue');
    f.time.now += SERVED_RELEASE_KEPT_MS;
    expect(await turn(f, f.controller, { release: to })).toBe('restart');
  });

  it('is bounded by nothing where its server\'s release is recorded under a name it cannot read', async () => {
    const f = fixture('unread-name');
    withRunnerUpdateState(f.home, state => { state.servers = { [serverUrl]: { release: '3.0.0-preview.1', schema: 1, tooNew: '3.0.0-preview.2' } }; });
    expect(f.controller.follows()).toBeUndefined();
    expect(await f.controller.declined({})).toBeUndefined();
    expect(await f.controller.idle()).toBe('restart');
    expect(readRunnerUpdateState(f.home).metadataFailure).toBeUndefined();
  });

  for (const [insisted, spoken] of [[false, true], [false, false], [true, true]]) it(`${insisted ? 'keeps a release a person chose' : 'goes back from a release it took by itself'} when the server ${spoken ? 'gives it no work' : 'does not speak its protocol'}`, async () => {
    const f = fixture(`without-work-${insisted}-${spoken}`);
    const older = spoken ? { schemaVersion: SERVER_SCHEMA_VERSION - 1 } : { error: 'protocol_version_unsupported', server_protocol: MEMBER_PROTOCOL - 1 };
    if (insisted) { f.controller.onContact({ release: from }); f.controller.queueManual({ aheadOfServer: true }); }
    expect(await turn(f, f.controller, insisted ? { release: from } : {})).toBe('restart');
    const updated = f.as(to), started = f.time.now;
    let running = false;
    await runRunnerUpdateHelper(path.join(f.home, 'runner', 'update.json'), { now: () => f.time.now, presence: () => running ? 'present' : 'absent',
      stop: () => { running = false; }, stopped: () => !running, probe: runnerCurrentReleaseProbe, removeGuardian: () => {},
      start: () => { running = true; return { unitFile: 'fixture', loaded: true, running, changed: true }; },
      wait: async () => { f.time.now += 60_000; await turn(f, updated, older); } });
    if (spoken) expect(f.time.now - started).toBeGreaterThanOrEqual(RUNNER_UPDATE_PROBATION_MS);
    expect(updated.statusPayload().lastResult).toMatchObject({ result: insisted ? 'updated' : 'rolled_back', toVersion: to, reason: expect.stringContaining('it takes no work. Run myco server update') });
    expect(fs.readFileSync(f.binaryPath, 'utf8')).toContain(insisted ? to : from);
    if (insisted) return;
    // The same server answers the older release: it is not tried again there until the server changes.
    const later = async (body: Record<string, unknown>) => { f.time.now += 24 * 60 * 60_000; f.controller.onContact(body); return f.controller.idle(); };
    const same = spoken ? older : { schemaVersion: SERVER_SCHEMA_VERSION - 1 };
    for (let contacts = 0; contacts < 2; contacts++) {
      expect(await later(same)).toBe('continue');
      expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
    }
    expect(await later(spoken ? { schemaVersion: SERVER_SCHEMA_VERSION } : { ...same, release: to })).toBe('restart');
  });
});

describe('runner update execution availability', () => {
  for (const stoppedAt of ['transfer', 'staged'] as const) it(`retries a stop during ${stoppedAt} immediately without reporting a refusal`, async () => {
    const stopping = new AbortController();
    let started: () => void = () => {};
    const downloading = new Promise<void>(resolve => { started = resolve; });
    const bytes = new TextEncoder().encode(`#!/bin/sh\nprintf '%s\\n' '${to}'\n`);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const f = fixture(`stop-${stoppedAt}`, {
      stage: async (params, deps) => {
        const result = await stageBinary(params, deps);
        if (stoppedAt === 'staged' && !stopping.signal.aborted) stopping.abort();
        return result;
      },
      stageDeps: createBinaryUpdateDeps({ downloadIdleTimeoutMs: RUNNER_REQUEST_TIMEOUT_MS, fetch: async url => {
        if (String(url).endsWith('/sums')) return new Response(`${digest}  myco-darwin-arm64\n`);
        started();
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
          controller.enqueue(bytes);
          if (stoppedAt === 'staged' || stopping.signal.aborted) controller.close();
        } }));
      } }),
    });
    const pending = f.controller.idle(undefined, stopping.signal);
    try {
      if (stoppedAt === 'transfer') { await downloading; await yieldIO(); stopping.abort(); }
      expect(await pending).toBe('continue');
      expect(f.controller.statusPayload().lastResult).toBeUndefined();
      expect(f.controller.statusPayload().updateState).toBeUndefined();
      expect(fs.readdirSync(versionsDir(f.home, process.platform))).toEqual([]);
      expect(await f.controller.idle()).toBe('restart');
    } finally { stopping.abort(); await pending; }
  });

  it('contacts during a trickling release, cleans up at the ceiling, retries later and hands off the completed release', async () => {
    const stopping = new AbortController(), deadlines: { at: number; controller: AbortController }[] = [];
    let at = 1000, downloads = 0, downloadStarted = 0, updatingContacts = 0, lastContact = 0, offline = false, waiting: ReadableStreamDefaultController<Uint8Array> | undefined;
    const bytes = new TextEncoder().encode(`#!/bin/sh\nprintf '%s\\n' '${to}'\n`);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const timers = spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController(); deadlines.push({ at: at + ms, controller }); return controller.signal;
    });
    const f = fixture('slow-release', { now: () => at, stage: stageBinary,
      installGuardian: () => { offline = true; return { unitFile: 'fixture', loaded: true, running: true, changed: true }; },
      stageDeps: createBinaryUpdateDeps({ downloadIdleTimeoutMs: RUNNER_REQUEST_TIMEOUT_MS, fetch: async url => {
        if (String(url).endsWith('/sums')) return new Response(`${digest}  myco-darwin-arm64\n`);
        downloads++;
        if (downloads === 1) downloadStarted = at;
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) { waiting = controller; controller.enqueue(bytes); },
          cancel() { waiting = undefined; },
        }));
      } }),
    });
    let retried = false, worker: ReturnType<typeof runWorker> | undefined;
    try {
      worker = runWorker({ serverUrl, token: 'fixture', lockDir: null, runRoot: path.join(f.home, 'runs'),
        only: [], signal: stopping.signal, pollIdleMs: 29_000, log: () => {},
        contactBody: () => ({ update: f.controller.contactPayload() }),
        onIdle: async signal => { const result = await f.controller.idle(undefined, signal); return result === 'continue' ? undefined : result; },
        wait: async () => {
          at += 29_000;
          if (downloads === 1) waiting?.enqueue(new Uint8Array([1]));
          if (downloads === 2 && updatingContacts > 3 && waiting) { waiting.close(); waiting = undefined; }
          for (const deadline of deadlines) if (at >= deadline.at) deadline.controller.abort(new Error('download ceiling exceeded'));
          await yieldIO();
          if (at > 10 * RUNNER_DOWNLOAD_TIMEOUT_MS) throw new Error('runner stopped contacting or retrying');
        },
        fetchImpl: (async (input, init) => {
          if (offline) return new Response(null, { status: 503 });
          if (new URL(String(input)).pathname === '/worker/claim') {
            expect(downloads).toBe(1);
            expect(at - downloadStarted).toBeGreaterThanOrEqual(RUNNER_DOWNLOAD_TIMEOUT_MS);
            expect(waiting).toBeUndefined();
            expect(fs.readdirSync(versionsDir(f.home, process.platform))).toEqual([]);
            expect(f.controller.statusPayload().lastResult).toMatchObject({ result: 'refused', reason: expect.stringContaining('ceiling exceeded') });
            expect(f.controller.statusPayload().updateState).toBeUndefined();
            expect(at).toBeLessThan(readRunnerUpdateState(f.home).nextCheckAt);
            at = readRunnerUpdateState(f.home).nextCheckAt;
            retried = true;
          } else {
            const report = JSON.parse(String(init?.body)).update;
            if (report.updateState?.phase === 'updating') {
              if (downloads === 1 && lastContact) expect(at - lastContact).toBeLessThan(120_000);
              lastContact = at;
              updatingContacts++;
              expect(f.controller.statusPayload().updateState?.phase).toBe('updating');
            }
          }
          return Response.json({ persisted: true, claimed: false, pollAfterMs: 29_000 }, { headers: { [FEATURES_HEADER]: EXECUTION_PROFILE_FEATURE } });
        }) as typeof fetch,
      });
      for (let tick = 0; tick < 8; tick++) await yieldIO();
      expect(updatingContacts).toBeGreaterThan(1);
      expect(await worker).toMatchObject({ driven: 0, refused: null, replaced: true });
      expect(retried).toBe(true);
      expect(updatingContacts).toBeGreaterThan(3);
      expect(readRunnerUpdateState(f.home).transaction?.toVersion).toBe(to);
    } finally { stopping.abort(); await worker; timers.mockRestore(); }
  });

  for (const [label, contents] of [['forward', JSON.stringify({ version: 2 })], ['corrupt', '{broken'],
    ['attempts', JSON.stringify({ version: 1, nextCheckAt: 0, lastCheckAt: null, latestVersion: null, failures: 0, attempts: 5 })],
    ['blocks', JSON.stringify({ version: 1, nextCheckAt: 0, lastCheckAt: null, latestVersion: null, failures: 0, blockedVersions: { bad: {} } })]] as const) {
    it(`quarantines ${label} metadata, reports it, and continues claiming`, async () => {
      const f = fixture(label);
      fs.mkdirSync(path.join(f.home, 'runner'), { recursive: true });
      fs.writeFileSync(path.join(f.home, 'runner', 'update.json'), contents);
      await claimsWork(f);
      expect(f.controller.contactPayload().lastResult).toMatchObject({ result: 'failed' });
      expect(fs.readdirSync(path.join(f.home, 'runner')).some(name => name.startsWith('update.json.quarantine-'))).toBe(true);
      expect(f.logs.some(line => /metadata|record/i.test(line))).toBe(true);
    });
  }

  it('abandons a stuck helper by its hard deadline and resumes claiming', async () => {
    const f = fixture('deadline');
    expect(await f.controller.idle()).toBe('restart');
    f.time.now += 30 * 60_000;
    await claimsWork(f);
    expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
    expect(f.controller.contactPayload().lastResult).toMatchObject({ result: 'failed', toVersion: to });
  });

  it('reports a helper nonzero start through the service stub and keeps claiming', async () => {
    const f = fixture('helper-exit', { installGuardian: () => ({ unitFile: 'fixture', loaded: true, running: false, changed: true, detail: 'helper exited 23' }) });
    await claimsWork(f);
    expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
    expect(f.controller.contactPayload().lastResult).toMatchObject({ result: 'failed', reason: expect.stringContaining('helper exited 23') });
  });

  it('defers cleanup held by another process without changing the successful update report', async () => {
    let removals = 0;
    const f = fixture('cleanup-contended', { removeGuardian: () => { removals++; } });
    expect(await f.controller.idle()).toBe('restart');
    withRunnerUpdateState(f.home, state => {
      delete state.transaction;
      state.nextCheckAt = f.time.now + 6 * 60 * 60_000;
      state.lastResults = { [serverUrl]: { fromVersion: from, toVersion: to, result: 'updated', at: f.time.now } };
      state.cleanup = { currentVersion: to, previousVersion: from, platform: process.platform, serverUrl, fromVersion: from, toVersion: to };
    });
    const payload = f.controller.contactPayload();
    const before = readRunnerUpdateState(f.home);
    const logs = [...f.logs];
    const holder = Bun.spawn([process.execPath, '--eval', `
      import { LifecycleLock } from ${JSON.stringify(path.resolve('packages/myco/src/utils/lifecycle-lock.ts'))};
      const held = LifecycleLock.acquire(${JSON.stringify(path.join(f.home, 'runner', '.update-cleanup.lock'))});
      if (!held.acquired) throw new Error('cleanup holder did not acquire its lock');
      console.log('held');
      for await (const chunk of Bun.stdin.stream()) break;
      held.lock.release();
    `], { cwd: f.home, env: sandboxChildEnv(f.home), stdin: 'pipe', stdout: 'pipe', stderr: 'inherit', timeout: 5000 });
    try {
      const ready = await holder.stdout.getReader().read();
      expect(new TextDecoder().decode(ready.value)).toBe('held\n');
      f.controller.startup();
      expect(await f.controller.idle()).toBe('continue');
      expect(readRunnerUpdateState(f.home)).toEqual(before);
      expect(f.controller.contactPayload()).toEqual(payload);
      expect(f.controller.contactPayload().updateState).toBeUndefined();
      expect(removals).toBe(0);
      expect(f.logs).toEqual(logs);
      await holder.stdin.write('release');
      await holder.stdin.end();
      expect(await holder.exited).toBe(0);
      expect(await f.controller.idle()).toBe('continue');
      const cleaned = readRunnerUpdateState(f.home);
      expect(cleaned.guardian).toBeUndefined();
      expect(cleaned.cleanup).toBeUndefined();
      expect(cleaned.cleanupFailures).toBe(0);
      expect(cleaned.cleanupReason).toBeUndefined();
      expect(cleaned.nextCleanupAt).toBeUndefined();
      expect(cleaned.lastResults).toEqual(before.lastResults);
      expect(f.controller.contactPayload()).toEqual(payload);
      expect(removals).toBe(1);
    } finally {
      holder.kill();
      await holder.exited;
    }
  });

  it('reports cleanup failure with backoff while continuing to claim', async () => {
    let removals = 0;
    const f = fixture('cleanup', { removeGuardian: () => { removals++; throw new Error('versions folder cannot be pruned'); } });
    expect(await f.controller.idle()).toBe('restart');
    withRunnerUpdateState(f.home, state => { delete state.transaction; state.cleanup = { failedVersion: to, currentVersion: from, platform: process.platform }; });
    await claimsWork(f);
    const reason = 'runner update cleanup failed: Error: versions folder cannot be pruned';
    expect(readRunnerUpdateState(f.home)).toMatchObject({ cleanupFailures: 1, cleanupReason: reason, nextCleanupAt: f.time.now + 60 * 60_000 });
    expect(f.controller.contactPayload()).toMatchObject({ lastResult: { result: 'failed', reason }, updateState: { phase: 'cleanup_pending', reason } });
    await f.controller.idle();
    expect(removals).toBe(1);
    f.time.now += 60 * 60_000;
    await f.controller.idle();
    expect(removals).toBe(2);
    expect(readRunnerUpdateState(f.home)).toMatchObject({ cleanupFailures: 2, cleanupReason: reason, nextCleanupAt: f.time.now + 2 * 60 * 60_000 });
  });

  it('backs off refused versions exponentially, retains the ETag and attempt identity', async () => {
    let stages = 0;
    const f = fixture('backoff', { stage: async () => { stages++; return { error: 'unsigned candidate' }; } });
    expect(await f.controller.idle()).toBe('continue');
    const first = f.controller.contactPayload().lastResult;
    f.time.now += 60 * 60_000;
    await f.controller.idle();
    expect(stages).toBe(2);
    expect(f.headers[1]?.get('if-none-match')).toBe('fixture-etag');
    expect(readRunnerUpdateState(f.home).nextCheckAt - f.time.now).toBe(2 * 60 * 60_000);
    expect(first?.attemptId).toBeString();
    expect(f.controller.contactPayload().lastResult?.attemptId).toBe(first?.attemptId);
    f.time.now += 60 * 60_000;
    await f.controller.idle();
    expect(stages).toBe(2);
  });

  it('reports unprunable version slots without holding execution or retrying every idle tick', async () => {
    let prunes = 0;
    const f = fixture('prune', { prune: () => { prunes++; } });
    for (const version of [from, to, '2.0.0-alpha.1']) fs.mkdirSync(path.dirname(versionBinaryPath(f.home, process.platform, version)), { recursive: true });
    withRunnerUpdateState(f.home, state => { state.cleanup = { currentVersion: from, platform: process.platform }; });
    await claimsWork(f);
    expect(prunes).toBe(1);
    expect(f.controller.contactPayload()).toMatchObject({ lastResult: { result: 'failed' }, updateState: { phase: 'cleanup_pending' } });
    await f.controller.idle();
    expect(prunes).toBe(1);
  });

  it('lets unexpected staging errors fail open and reports the failure', async () => {
    const f = fixture('stage-throws', { stage: async () => { throw new Error('unexpected stage IO error'); } });
    await claimsWork(f);
    expect(f.controller.contactPayload().lastResult).toMatchObject({ result: 'failed', reason: expect.stringContaining('stage IO error') });
    withRunnerUpdateState(f.home, state => { state.lastResults![serverUrl] = { fromVersion: from, toVersion: to, result: 'updated', at: f.time.now + 1 }; });
    expect(f.controller.contactPayload().lastResult?.result).toBe('updated');
    // One asked for is answered with the failure: kept, it would be tried again at every turn.
    f.controller.queueManual();
    const { id } = readRunnerUpdateState(f.home).requests![serverUrl]!;
    expect(await f.controller.idle()).toBe('continue');
    expect(f.controller.contactPayload().lastResult).toMatchObject({ result: 'failed', requestId: id });
    expect(readRunnerUpdateState(f.home).requests?.[serverUrl]).toBeUndefined();
  });

  for (const clear of ['expiry', 'manual', 'dashboard'] as const) it(`retries an expiring block through ${clear}`, async () => {
    let stages = 0;
    const f = fixture(`clear-${clear}`, { stage: async () => { stages++; return { error: 'candidate refused' }; } });
    withRunnerUpdateState(f.home, state => { state.blockedVersions = { [to]: { until: f.time.now + 24 * 60 * 60_000, reason: 'crashed' } }; });
    await f.controller.idle();
    expect(stages).toBe(0);
    expect(f.controller.contactPayload().blockedVersion?.version).toBe(to);
    if (clear === 'expiry') f.time.now += 24 * 60 * 60_000;
    else if (clear === 'manual') f.controller.queueManual();
    else f.controller.onContact({ updateRequest: { id: 'retry-block', requestedAt: f.time.now, clearBlock: true } });
    await f.controller.idle();
    expect(stages).toBe(1);
    expect(f.controller.contactPayload().blockedVersion).toBeUndefined();
    expect(f.controller.contactPayload().lastResult?.result).toBe('refused');
  });

  it('drops the conditional release cache when the install channel changes', async () => {
    const f = fixture('channel-cache', { stage: async () => ({ error: 'refused alpha' }) });
    await f.controller.idle();
    writeInstallMarker(f.home, { channel: 'stable', source: 'curl', bin: f.binaryPath });
    f.time.now += 60 * 60_000;
    await f.controller.idle();
    expect(f.headers[1]?.has('if-none-match')).toBe(false);
    expect(f.controller.contactPayload().latestVersion).toBeNull();
  });

  for (const { asks, request, installs, named = false } of [
    { asks: 'nobody', request: undefined, installs: null }, { asks: 'a person', request: {}, installs: null },
    { asks: 'a person, for this run\'s channel', request: { channel: 'alpha' as const }, installs: to, named: true },
  ]) it(`installs what the channel saved during the download offers where ${asks} asked for an update`, async () => {
    const f = fixture(`changed-${asks}`), staged = { count: 0 };
    const controller = f.as(from, serverUrl, { stage: async () => {
      staged.count++;
      setUpdatePreferences(f.home, { channel: 'stable' });
      return f.stage();
    } });
    if (request) controller.queueManual(request);
    expect(await controller.idle()).toBe(installs === null ? 'continue' : 'restart');
    const state = readRunnerUpdateState(f.home);
    expect({ staged: staged.count, handed: state.transaction?.toVersion ?? null, kept: fs.existsSync(versionBinaryPath(f.home, process.platform, to)), waiting: state.requests?.[serverUrl], result: state.lastResults?.[serverUrl]?.result })
      .toEqual({ staged: 1, handed: installs, kept: named, waiting: undefined, result: asks === 'a person' ? 'no_update' : undefined });
    if (!named) expect(controller.contactPayload()).toMatchObject({ channel: 'stable', latestVersion: null });
  });

  it('chooses once more where the channel changed during the download, and leaves the rest for the next look', async () => {
    let staged = 0;
    const f = fixture('changing', { fetch: (async () => Response.json([{ tag_name: 'myco/v2.0.0', prerelease: false,
      assets: [{ name: 'myco-darwin-arm64', browser_download_url: 'https://fixture.invalid/binary' }, { name: 'SHA256SUMS', browser_download_url: 'https://fixture.invalid/sums' }] }])) as unknown as typeof fetch,
      stage: async () => { if (++staged > 5) throw new Error('downloads without end'); setUpdatePreferences(f.home, { channel: staged % 2 === 1 ? 'stable' : 'alpha' }); return f.stage(); } });
    const asked = f.controller.queueManual();
    expect(await f.controller.idle()).toBe('continue');
    const state = readRunnerUpdateState(f.home);
    expect({ staged, handed: state.transaction, waits: state.requests?.[serverUrl]?.id, next: state.nextCheckAt }).toEqual({ staged: 2, handed: undefined, waits: asked, next: 0 });
  });

  for (const operation of ['idle-success', 'idle-failure', 'check', 'stage-refusal'] as const) it(`preserves a manual request arriving during ${operation}`, async () => {
    let arrived: () => void = () => {};
    let stages = 0, queued = false;
    const f = fixture(`arrival-${operation}`, operation === 'stage-refusal' ? { stage: async () => { stages++; arrived(); return { error: 'stage refused' }; } }
      : { fetch: (async _url => { arrived(); return operation === 'idle-failure' ? new Response(null, { status: 503 }) : Response.json([]); }) as typeof fetch });
    arrived = () => { if (!queued) { queued = true; f.controller.queueManual(); } };
    if (operation === 'check') await f.controller.check(); else await f.controller.idle();
    const request = readRunnerUpdateState(f.home).requests?.[serverUrl];
    expect(request?.manual).toBe(true);
    await f.controller.idle();
    expect(f.controller.contactPayload().lastResult?.requestId).toBe(request!.id);
    if (operation === 'stage-refusal') expect(stages).toBe(2);
  });

  it('uses a one-shot guardian copied from the trusted current binary', async () => {
    const f = fixture('trusted', { probe: (_file, version) => version === from ? { runs: false, detail: 'strict current signature rejected' } : { runs: true } });
    expect(await f.controller.idle()).toBe('restart');
    const guardian = readRunnerUpdateState(f.home).guardian!;
    expect(guardian.binaryPath).toBe(path.join(f.home, 'runner', 'guardian', process.platform === 'win32' ? 'myco.exe' : 'myco'));
    expect(fs.readFileSync(guardian.binaryPath)).toEqual(fs.readFileSync(f.binaryPath));
    const candidate = versionBinaryPath(f.home, process.platform, to);
    expect(spawnSync(candidate, ['runner', '__apply-update'], { cwd: f.home, env: process.env }).status).toBe(23);
    expect(guardian.unit).toHaveProperty('restart', 'never');
    expect(renderUnit(guardian, servicePaths(guardian, 'darwin'), 'darwin')).toMatch(/<key>KeepAlive<\/key>\s*<false\/>/);
    expect(renderUnit(guardian, servicePaths(guardian, 'linux'), 'linux')).toContain('Restart=no');
    expect(renderUnit(guardian, servicePaths(guardian, 'win32'), 'win32')).not.toContain('<Repetition>');
  });

  it('only accepts health refusal from the installed transaction program', async () => {
    const f = fixture('refusal-owner');
    expect(await f.controller.idle()).toBe('restart');
    const tx = readRunnerUpdateState(f.home).transaction!;
    const otherPath = path.join(f.home, 'other', 'myco');
    const other = createRunnerUpdateController({ home: f.home, serverUrl, binaryPath: otherPath, currentVersion: to,
      serviceSpec: { ...tx.serviceSpec, binaryPath: otherPath }, log: () => {} });
    other.recordHealthRefusal('foreign program refused');
    expect(readRunnerUpdateState(f.home).transaction?.healthRefusal).toBeUndefined();
    const installed = createRunnerUpdateController({ home: f.home, serverUrl, binaryPath: f.binaryPath, currentVersion: to,
      serviceSpec: tx.serviceSpec, log: () => {} });
    installed.recordHealthRefusal('installed program refused');
    expect(readRunnerUpdateState(f.home).transaction?.healthRefusal).toBe('installed program refused');
  });

  it('supersedes a stale handoff after another installed version takes over and resumes claiming', async () => {
    const f = fixture('superseded');
    expect(await f.controller.idle()).toBe('restart');
    const tx = readRunnerUpdateState(f.home).transaction!;
    const currentVersion = '2.0.0-alpha.4';
    fs.writeFileSync(f.binaryPath, `#!/bin/sh\nprintf '%s\\n' '${currentVersion}'\n`);
    const installed = createRunnerUpdateController({ home: f.home, serverUrl, binaryPath: f.binaryPath, currentVersion,
      serviceSpec: tx.serviceSpec, log: () => {}, deps: { now: () => f.time.now, removeGuardian: () => {} } });
    await claimsWork({ ...f, controller: installed });
    expect(readRunnerUpdateState(f.home).transaction).toBeUndefined();
    expect(installed.contactPayload().lastResult).toMatchObject({ result: 'failed', reason: expect.stringContaining('superseded') });
    expect(readRunnerUpdateState(f.home).blockedVersions?.[to]).toBeUndefined();
    expect(fs.readFileSync(f.binaryPath, 'utf8')).toContain(currentVersion);
  });

  it('keeps a foreground program from holding or abandoning the installed handoff', async () => {
    const f = fixture('foreground-handoff');
    expect(await f.controller.idle()).toBe('restart');
    const tx = readRunnerUpdateState(f.home).transaction!;
    const otherPath = path.join(f.home, 'other-program', 'myco');
    const foreground = createRunnerUpdateController({ home: f.home, serverUrl, binaryPath: otherPath, currentVersion: from,
      serviceSpec: { ...tx.serviceSpec, binaryPath: otherPath }, log: () => {}, deps: { now: () => f.time.now } });
    await claimsWork({ ...f, controller: foreground });
    f.time.now += 30 * 60_000;
    await claimsWork({ ...f, controller: foreground });
    expect(readRunnerUpdateState(f.home).transaction?.id).toBe(tx.id);
    expect(readRunnerUpdateState(f.home).lastResults?.[serverUrl]).toBeUndefined();
  });
});
