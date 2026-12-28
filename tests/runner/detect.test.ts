import { describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorker } from '@myco/runner/loop.js';
import { detectHarnesses, detectHarnessesAsync, harnessDetection, type DetectedHarness } from '@myco/runner/detect.js';
import { FEATURES_HEADER } from '@goondocks/myco-shared/member-protocol';
import { EXECUTION_PROFILE_FEATURE } from '@goondocks/myco-shared/execution-profile';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';

const quote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * A machine whose `claude` answers its login probe, logging each (slowly where `slow`), and prints `printed` for
 * `--version` after `versionSeconds`, logging each ask with the asking process.
 */
async function withProbeFixture(run: (fixture: { root: string; probes: string; running: string; versions: string }) => Promise<void>,
  { slow = false, printed = '2.1.3 (Claude Code)', versionSeconds = 0 }: { slow?: boolean; printed?: string; versionSeconds?: number } = {}): Promise<void> {
  const root = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-probe-')));
  const home = join(root, 'home');
  const bin = join(root, 'bin');
  mkdirSync(home); mkdirSync(bin);
  const probes = join(root, 'probes');
  const running = join(root, 'running');
  const versions = join(root, 'versions');
  writeFileSync(join(bin, 'claude'), [
    '#!/bin/sh',
    `if [ "$1" = "--version" ]; then printf 'asked %s\\n' $$ >> ${quote(versions)}; sleep ${versionSeconds}; printf '%s\\n' ${quote(printed)}; exit 0; fi`,
    `printf 'probe\\n' >> ${quote(probes)}`,
    `touch ${quote(running)}`,
    slow ? 'sleep 0.2' : '',
    `rm ${quote(running)}`,
    'exit 0',
  ].join('\n'), { mode: 0o755 });
  const before = { ...process.env };
  Object.assign(process.env, { HOME: home, CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'), MYCO_HOME: join(home, '.myco'), PATH: `${bin}:/usr/bin:/bin` });
  try { await run({ root, probes, running, versions }); } finally {
    for (const key of Object.keys(process.env)) if (!(key in before)) delete process.env[key];
    Object.assign(process.env, before);
  }
}

const answer = (body: Record<string, unknown>): Response => Response.json(body, {
  headers: { [FEATURES_HEADER]: EXECUTION_PROFILE_FEATURE },
});

describe('worker login probe cadence', () => {

  it('never holds a claim for a version probe that has not answered', async () => {
    await withProbeFixture(async ({ root, versions }) => {
      const stopping = new AbortController();
      const started = performance.now();
      let first: { offer: unknown; afterMs: number } | null = null;
      await runWorker({
        serverUrl: 'https://fixture.invalid', token: 'fixture', lockDir: null, runRoot: join(root, 'runs'),
        only: ['claude-code'], pollIdleMs: 1, signal: stopping.signal, log: () => {},
        fetchImpl: (async (input, init) => {
          if (new URL(String(input)).pathname === '/worker/claim') {
            first = { offer: (JSON.parse(String(init?.body)) as { harnesses: unknown[] }).harnesses[0], afterMs: performance.now() - started };
            stopping.abort();
          }
          return answer({ persisted: true, claimed: false, reason: 'no_work', pollAfterMs: 1 });
        }) as typeof fetch,
      });
      expect(first!.offer).toMatchObject({ id: 'claude-code', installed: true, authenticated: true });
      expect(first!.offer).not.toHaveProperty('version');
      expect(first!.afterMs).toBeLessThan(2_000);
      // The stopped worker leaves no probe behind. A probe stopped before it recorded itself wrote no file.
      for (let waited = 0; waited < 500 && !existsSync(versions); waited += 25) await new Promise(resolve => setTimeout(resolve, 25));
      if (existsSync(versions)) expect(() => process.kill(Number(readFileSync(versions, 'utf8').trim().split(' ')[1]), 0)).toThrow();
    }, { versionSeconds: 3 });
  });
});

describe('worker detection snapshots', () => {
  const detected: DetectedHarness[] = [{ id: 'claude-code', installed: true, authenticated: true }];

  it('refuses an in-flight snapshot invalidated before its probe settles', async () => {
    const oldProbe = Promise.withResolvers<DetectedHarness[]>();
    const newProbe = Promise.withResolvers<DetectedHarness[]>();
    const refreshed = [{ id: 'claude-code', installed: true, authenticated: false }];
    let probes = 0;
    const detection = harnessDetection({ clock: () => 0, detect: () => ++probes === 1 ? oldProbe.promise : newProbe.promise });
    const firstRead = detection.read();
    detection.invalidate();
    const nextRead = detection.read();
    oldProbe.resolve(detected);
    newProbe.resolve(refreshed);
    expect(await Promise.all([firstRead, nextRead])).toEqual([refreshed, refreshed]);
    expect(await detection.read()).toEqual(refreshed);
    expect(probes).toBe(2);
  });
});

it('a failing command probe is not rescued by a credential file in either detection mode', async () => {
  await withProbeFixture(async ({ root }) => {
    const claude = join(process.env.CLAUDE_CONFIG_DIR!, '.credentials.json');
    mkdirSync(process.env.CLAUDE_CONFIG_DIR!, { recursive: true });
    writeFileSync(claude, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-only' } }));
    writeFileSync(join(root, 'bin', 'claude'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect(detectHarnesses(['claude-code'])).toEqual([{ id: 'claude-code', installed: true, authenticated: false }]);
    for (const credentialBytes of [true, false]) expect(await detectHarnessesAsync(['claude-code'], undefined, { credentialBytes }))
      .toEqual([{ id: 'claude-code', installed: true, authenticated: false }]);
  });
});

it('probes sign-in with the launch environment exclusions declared by the harness', async () => {
  await withProbeFixture(async ({ root }) => {
    const before = process.env.CLAUDE_CODE_USE_VERTEX;
    process.env.CLAUDE_CODE_USE_VERTEX = 'fixture-provider-override';
    writeFileSync(join(root, 'bin', 'claude'), '#!/bin/sh\ntest -z "$CLAUDE_CODE_USE_VERTEX"\n', { mode: 0o755 });
    try {
      expect(detectHarnesses(['claude-code'])).toEqual([{ id: 'claude-code', installed: true, authenticated: true }]);
      expect(await detectHarnessesAsync(['claude-code'])).toEqual([{ id: 'claude-code', installed: true, authenticated: true }]);
    } finally {
      if (before === undefined) delete process.env.CLAUDE_CODE_USE_VERTEX;
      else process.env.CLAUDE_CODE_USE_VERTEX = before;
    }
  });
});
