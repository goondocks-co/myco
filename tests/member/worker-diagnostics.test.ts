import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { HARNESS_STOP_FEATURE } from '@goondocks/myco-shared/run-protocol';
import { FEATURES_HEADER } from '@goondocks/myco-shared/member-protocol';
/**
 * A harness that stops on a missing login, a rate limit, a timeout or a crash is recorded by its coded reason, read
 * by each driver from that harness's own stream (`tests/fixtures/runner/diagnostics/`): Claude Code and Codex from a
 * stub that writes the recorded stream and stderr and exits as the harness did, the agent protocol from a peer that
 * answers as OpenCode does. The words the harness said — each case carries a secret — never reach the run's error;
 * a worker keeps them only in its local diagnostics log, bounded and rotated.
 */
import { describe, expect, it } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyDiagnostic, harnessStoppedError, shapeRunError, type RunDiagnosticCode } from '@goondocks/myco-shared/run-text';
import { runWorker } from '@myco/runner/loop.js';
import { diagnosticLogPath, keepDiagnostic, maskedDetail } from '@myco/runner/diagnostic-log.js';
import type { RunEvent } from '@myco/runner/events.js';
import { profileWorkerServer } from '../helpers/profile-worker-server.js';
import { STUB_PROFILE } from '../helpers/stub-profile-harness.ts';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';
import { AWS_SECRET, CORPUS, OPENAI_KEY } from '../helpers/secret-corpus.ts';

const CASES = ['login_missing', 'rate_limited', 'timed_out', 'crashed'] as const;
type Case = (typeof CASES)[number];
interface NativeCase { recorded: boolean; stdout: string[]; stderr: string; exit: number }

const fixture = <T>(name: string): Record<Case, T> => JSON.parse(readFileSync(new URL(`../fixtures/runner/diagnostics/${name}`, import.meta.url), 'utf8')) as Record<Case, T>;

/** Every string in a value with `{{SECRET}}` replaced. */
function withSecret<T>(value: T, secret: string): T {
  return JSON.parse(JSON.stringify(value), (_key, field: unknown) => (typeof field === 'string' ? field.replaceAll('{{SECRET}}', secret) : field)) as T;
}

/** A stub on PATH under `name` that writes these stdout lines and this stderr, then exits as told; a login probe exits 0. */
function stub(name: string, recorded: NativeCase): string {
  const dir = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-diagnostic-')));
  writeFileSync(join(dir, 'stdout.jsonl'), `${recorded.stdout.join('\n')}\n`);
  writeFileSync(join(dir, 'stderr.txt'), recorded.stderr);
  writeFileSync(join(dir, name), [
    '#!/bin/sh',
    'if [ "$1" = "auth" ]; then exit 0; fi',
    `cat "${join(dir, 'stdout.jsonl')}"`,
    `cat "${join(dir, 'stderr.txt')}" >&2`,
    `exit ${recorded.exit}`,
  ].join('\n'), { mode: 0o755 });
  chmodSync(join(dir, name), 0o755);
  return dir;
}

/** What a run's record carries of a harness that ended so: the worker's coded error, and the Deployment's re-check of it. */
function recorded(harness: string, events: readonly RunEvent[]): { code: RunDiagnosticCode; error: string; stored: string } {
  const last = events.at(-1)!;
  if (last.kind !== 'ended' || last.stop !== 'error') throw new Error(`the harness ended ${JSON.stringify(last)}`);
  const diagnostic = classifyDiagnostic(harness, last);
  const error = harnessStoppedError('error', diagnostic);
  return { code: diagnostic.code, error, stored: shapeRunError(error, harness)! };
}

async function withPath<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.PATH;
  process.env.PATH = `${dir}:${previous ?? ''}`;
  try { return await fn(); } finally { process.env.PATH = previous; }
}

describe('a worker driving a harness that fails', () => {
  for (const supported of [false, true]) it(`reports only structured diagnostics to a supporting server: ${supported}`, async () => {
    const scratch = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-worker-diagnostics-')));
    const ends: Array<Record<string, unknown>> = [];
    // A harness may echo run and provider credentials before any other diagnostic text.
    const credential = 'plainCredentialValue1';
    const said = [`${credential} tok_run tok hello hunter22 world /Users/chris/Repos/secret-project/notes.md Customer ACME Corp invoice 4411 for Jane Doe`, ...CORPUS.map((leak) => leak.command)].join('\n');
    const dir = stub('claude', { recorded: false, stdout: ['{"type":"system","subtype":"init","session_id":"s"}'], stderr: said, exit: 3 });
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(typeof input === 'string' || input instanceof URL ? input : input.url);
      if (url.endsWith('/worker/claim')) {
        return Response.json({
          persisted: true, claimed: true, heartbeatMs: 60_000,
          run: { projectId: 'proj_1', id: 'run_said', task: 'title-summary', instruction: 'do it', harness: 'claude-code', runToken: MYCO_TOKENS.run.format('tok_run'.padEnd(43, 'x')), credentialEnv: { ANTHROPIC_API_KEY: credential }, profile: STUB_PROFILE, timeoutSeconds: 300 },
        });
      }
      if (url.endsWith('/worker/end')) { ends.push(JSON.parse(String(init?.body)) as Record<string, unknown>); return Response.json({ persisted: true, ended: true }); }
      return Response.json({ persisted: true });
    }) as unknown as typeof fetch;
    const logged: string[] = [];
    await withPath(dir, () => runWorker({
      serverUrl: 'https://deployment.example', token: 'tok', lockDir: null, only: ['claude-code'],
      runRoot: join(scratch, 'runs'), diagnosticRoot: join(scratch, 'diagnostics'),
      once: true, pollIdleMs: 3_000, log: (line) => { logged.push(line); }, fetchImpl: (async (input, init) => {
        const response = await profileWorkerServer(fetchImpl)(input, init);
        if (supported) response.headers.set(FEATURES_HEADER, [response.headers.get(FEATURES_HEADER), HARNESS_STOP_FEATURE].filter(Boolean).join(','));
        return response;
      }) as typeof fetch, signal: new AbortController().signal,
    }));
    if (supported) expect(ends[0]?.harnessStop).toMatchObject({ code: 'crashed', exitCode: 3 });
    else expect(ends[0]?.harnessStop).toBeUndefined();
    expect(JSON.stringify(ends)).not.toContain(credential);
    for (const privateText of ['tok_run', 'hunter22', '/Users/chris/Repos/secret-project', 'ACME Corp']) expect(JSON.stringify(ends)).not.toContain(privateText);
    expect(ends[0]?.harnessStop).not.toHaveProperty('detail');
    expect(ends.map(({ status, error }) => ({ status, error }))).toEqual([{ status: 'failed', error: 'the harness stopped: error (crashed; exit code 3)' }]);
    const leaked = CORPUS.flatMap((leak) => leak.secrets.filter((secret) => [JSON.stringify(ends), ...logged].some((text) => text.includes(secret))).map((secret) => `${leak.name}: ${secret}`));
    expect(leaked).toEqual([]);
    const kept = readFileSync(diagnosticLogPath(join(scratch, 'diagnostics')), 'utf8');
    expect(JSON.parse(kept.trim())).toMatchObject({ runId: 'run_said', harness: 'claude-code', error: 'the harness stopped: error (crashed; exit code 3)' });
    expect(kept).not.toContain('hunter22');
    expect(kept).not.toContain(credential);
    expect(kept).not.toContain(OPENAI_KEY);
    expect(statSync(diagnosticLogPath(join(scratch, 'diagnostics'))).mode & 0o777).toBe(0o600);
  }, 20_000);
});

describe('first Claude Code login recovery', () => {
  for (const mode of ['recovers', 'tool-called'] as const) {
    it(`rechecks readiness and bounds retries: ${mode}`, async () => {
      const scratch = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-first-login-')));
      const count = join(scratch, 'starts');
      const probes = join(scratch, 'probes');
      const secret = 'fixture-run-secret';
      const said = `authentication_failed: please run /login; keychain is not ready ${secret} ${OPENAI_KEY} tok_run tok_worker`;
      const failure = withSecret(fixture<NativeCase>('claude-code.json').login_missing, said);
      const tool = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call_1', name: 'mcp__myco__myco_run_sessions', input: {} }] } });
      const failureLines = failure.stdout.map((line) => {
        const row = JSON.parse(line);
        return JSON.stringify(row.type === 'result' ? { ...row, total_cost_usd: 0.2, usage: { input_tokens: 11, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } : row);
      });
      if (mode === 'tool-called') failureLines.unshift(tool);
      writeFileSync(join(scratch, 'failure'), failureLines.join('\n') + '\n');
      writeFileSync(join(scratch, 'success'), [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call_1', name: 'mcp__myco__myco_run_sessions', input: {} }] } }), JSON.stringify({ type: 'result', subtype: 'success', stop_reason: 'end_turn', is_error: false, total_cost_usd: 0.3, usage: { input_tokens: 17, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } })].join('\n') + '\n');
      writeFileSync(join(scratch, 'claude'), [
        '#!/bin/sh',
        `if [ "$1" = --version ]; then echo '2.1.3 (Claude Code)'; exit 0; fi`,
        `if [ "$1" = auth ]; then echo probe >> "${probes}";  exit 0; fi`,
        `echo run >> "${count}"`,
        `echo "$PWD" >> "${join(scratch, 'directories')}"`,
        `while [ "$#" -gt 0 ]; do if [ "$1" = --mcp-config ]; then shift; echo "$1" >> "${join(scratch, 'configs')}"; test -f "$1" || exit 2; fi; shift; done`,
        `n=$(wc -l < "${count}")`,
        mode === 'recovers' ? `if [ "$n" -eq 1 ]; then cat "${join(scratch, 'failure')}"; else cat "${join(scratch, 'success')}"; fi`
          : `cat "${join(scratch, 'failure')}"`,
      ].join('\n'), { mode: 0o755 });
      const stopping = new AbortController();
      const ends: Array<Record<string, unknown>> = [];
      let claims = 0;
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url.endsWith('/worker/claim')) {
          claims++;
          return Response.json({ persisted: true, claimed: true, heartbeatMs: 60_000,
            run: { id: `run_${claims}`, attemptId: `attempt_${claims}`, projectId: 'proj_1', task: 'title-summary', instruction: 'do it', harness: 'claude-code', runToken: MYCO_TOKENS.run.format('tok_run'.padEnd(43, 'x')),
              credentialEnv: {}, profile: STUB_PROFILE, timeoutSeconds: 60 },
          });
        }
        if (url.endsWith('/worker/end')) {
          ends.push(JSON.parse(String(init?.body)));
          stopping.abort();
        }
        return Response.json({ persisted: true, ended: true });
      }) as typeof fetch;
      await withPath(scratch, () => runWorker({ serverUrl: 'https://deployment.example', token: 'tok_worker', lockDir: null,
        runRoot: join(scratch, 'runs'), diagnosticRoot: join(scratch, 'diagnostics'), only: ['claude-code'], pollIdleMs: 1,
        signal: stopping.signal, log: () => {}, fetchImpl: profileWorkerServer(fetchImpl),
      }));
      expect(ends.map((end) => end.status)).toEqual([mode === 'recovers' ? 'completed' : 'failed']);
      expect(readFileSync(count, 'utf8').trim().split('\n')).toHaveLength(mode === 'tool-called' ? 1 : 2);
      expect(readFileSync(probes, 'utf8').trim().split('\n')).toHaveLength(mode === 'tool-called' ? 1 : 2);
      if (mode === 'recovers') {
        const directories = readFileSync(join(scratch, 'directories'), 'utf8').trim().split('\n');
        const configs = readFileSync(join(scratch, 'configs'), 'utf8').trim().split('\n');
        expect(new Set(directories).size).toBe(2);
        expect(new Set(configs).size).toBe(2);
        expect(configs).toEqual(directories.map((dir) => join(dir, 'mcp.json')));
        expect(directories.every((dir) => !existsSync(dir))).toBe(true);
        expect(ends[0]!.usage).toMatchObject({ inputTokens: 28, outputTokens: 8, estimatedCostUsd: 0.5 });
      }
      const kept = readFileSync(diagnosticLogPath(join(scratch, 'diagnostics')), 'utf8');
      expect(kept).toContain('the harness stopped: error (invalid_key)');
      expect(kept).not.toContain(secret);
      expect(kept).not.toContain(OPENAI_KEY);
      expect(kept).not.toContain('tok_run');
      expect(kept).not.toContain('tok_worker');
    }, 20_000);
  }
});

describe('the local diagnostics log', () => {
  it('masks every credential value verbatim and every known key shape before it writes', () => {
    const dir = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-diagnostic-log-')));
    keepDiagnostic(dir, { runId: 'run_1', harness: 'codex', error: 'e', detail: `auth with plainCredentialValue1, then ${OPENAI_KEY} and Bearer ${AWS_SECRET}` }, Date.now(), { secrets: ['plainCredentialValue1', 'x'] });
    const kept = readFileSync(diagnosticLogPath(dir), 'utf8');
    for (const secret of ['plainCredentialValue1', OPENAI_KEY, AWS_SECRET]) expect(kept).not.toContain(secret);
    expect(kept).not.toContain('auth with');
    expect(maskedDetail('the harness stopped: error (timed_out)')).toBe('…');
  });
});
