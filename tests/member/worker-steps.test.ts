import { runningEnv as sqliteEnv } from '../myco-server/helpers/running-env.js';
import { CORPUS } from '../helpers/secret-corpus.ts';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
/**
 * A worker's step log: what each harness's calls read as, what the log never holds, and how it reaches the Deployment.
 *
 * The drivers run against their harnesses' streams and the log is built from their events by the harness's own
 * manifest rules, so these feed the real drivers and the real rules rather than restating either. The log's delivery
 * runs the shipped worker against the real server pipeline, as `worker-claim-wire.test.ts` does.
 */
import { describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harnessById } from '@myco/runner/harnesses.js';
import { StepLog } from '@myco/runner/steps.js';
import { outboxDir, writeStepOutbox, type StepOutboxEntry } from '@myco/runner/step-outbox.js';
import { runWorker } from '@myco/runner/loop.js';
import { deploymentScopedHeaders } from '@myco/member/constants.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { runnerCredential } from '../myco-server/helpers/worker-principal.js';
import { WORKER_STEPS_FEATURE } from '@goondocks/myco-shared/worker-steps';
import { FEATURES_HEADER } from '@goondocks/myco-shared/member-protocol';
import { turnOnGatedCapabilities } from '../myco-server/helpers/fixtures.ts';
import { PROFILE_STUB_DETECTED, PROFILE_STUB_HARNESS, stubProfileHarness } from '../helpers/stub-profile-harness.ts';
import { withRunMcp } from '../helpers/run-mcp-fetch.ts';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';

const NOW = 1_800_000_000_000;

describe('a step log from a harness\'s stream', () => {
  it('names no credential the run was handed, though it reads as a path, holds another, comes late or names a tool', () => {
    const log = new StepLog(harnessById('claude-code')!, () => NOW, ['words/called-a-key', 'words-called-a-key', '--plain=words-called-a-key']);
    log.observe({ kind: 'tool_call', name: 'Bash', status: 'ok', input: { command: 'cat --plain=words-called-a-key' } });
    log.observe({ kind: 'tool_call', name: 'Bash', callId: 'late', status: 'started' });
    log.observe({ kind: 'tool_call', name: 'Bash', callId: 'late', status: 'ok', input: { command: 'cat words/called-a-key' } });
    log.observe({ kind: 'tool_call', name: 'words-called-a-key', status: 'ok' });
    expect(log.result().steps.map(({ tool, target }) => [tool, target])).toEqual([['Bash', 'cat …'], ['Bash', 'cat …'], ['tool', null]]);
  });
});

/** A run's tool calls in the stub harness's stream, and the four steps they read as. */
const STUB_LINES = [
  '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_1","name":"Read","input":{"file_path":"README.md"}}]}}',
  '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_1","content":"# readme"}]}}',
  '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"tu_2","name":"Bash","input":{"command":"git log -1"}}]}}',
  '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"tu_2","content":"commit abc"}]}}',
  '{"type":"stream_event","event":{}}',
];

async function wire(opts: { advertise?: boolean; lines?: readonly string[]; slowPages?: boolean; failure?: boolean } = {}) {
  expect(stubProfileHarness({ lines: opts.lines ?? STUB_LINES, ...(opts.failure ? { ending: '{"type":"result","subtype":"error_during_execution","is_error":true,"stop_reason":"error","errors":["fixture failure"]}' } : {}) })).toEqual(PROFILE_STUB_DETECTED);
  const e = sqliteEnv({ workerLogin: true });
  expect(await settingsWriter(e.db).setLeaf('agent.tasks',{'title-summary':{reasoningLevel:'default'}},'fixture',NOW))
    .toEqual({applied:true});
  turnOnGatedCapabilities(e.sqlite, ['proj_1']);
  let clock = Date.now();
  const now = () => opts.slowPages ? clock : Date.now();
  const server = createServer({ now, sourceOf: () => '1.2.3.4', fetchImpl: (input, init) => fetch(input, init) });
  const sent: Array<{ path: string; body: string }> = [];
  let refuseSteps = false;
  let advertising = opts.advertise !== false;
  let onClaim: (() => void) | null = null;
  const closed: unknown[] = [];
  let deliveryTicks = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(typeof input === 'string' || input instanceof URL ? String(input) : input.url, init);
    const path = new URL(request.url).pathname;
    const body = request.method === 'POST' ? await request.clone().text() : '';
    sent.push({ path, body });
    if (path === '/worker/steps' && refuseSteps) return new Response('unavailable', { status: 503 });
    if (path === '/worker/claim' && onClaim !== null) onClaim();
    if (path === '/worker/steps' && opts.slowPages) {
      const timer = setInterval(() => { deliveryTicks += 1; }, 1);
      try { await Bun.sleep(6); clock += 6_000; } finally { clearInterval(timer); }
    }
    const answer = await server.handleRequest(request, e.serverEnv);
    if (path === '/worker/end') closed.push(await answer.clone().json());
    if (advertising) return answer;
    const headers = new Headers(answer.headers);
    headers.set(FEATURES_HEADER, (headers.get(FEATURES_HEADER) ?? '').split(',').filter((feature) => feature !== WORKER_STEPS_FEATURE).join(','));
    return new Response(answer.body, { status: answer.status, headers });
  }) as unknown as typeof fetch;
  const token = (await runnerCredential(e.db, 'fixture-runner', NOW)).token;
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  e.sqlite.run(
    `INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec, run_context, instruction)
     VALUES ('proj_1', 'run_steps', 'myco-agent', 'title-summary', 'queued', ?, 'worker', ?, ?, 'do it')`,
    [NOW, JSON.stringify({ serverUrl: 'https://s', params:{session_id:'steps-session',mode:'claim'}, actor: 'deployment', timeoutSeconds: 300 }), JSON.stringify({ timeoutSeconds: 300 })],
  );
  const home = removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-worker-home-')));
  const runRoot = join(home, 'runs');
  const stepRoot = join(home, 'steps');
  const attach = async (once: boolean) => {
    const stopping = new AbortController();
    const bound = setTimeout(() => { stopping.abort(); }, 10_000);
    if (!once) onClaim = () => { stopping.abort(); };
    try {
      return await withRunMcp('https://deployment.example', (request) => server.handleRequest(request, e.serverEnv), () => runWorker({
        serverUrl: 'https://deployment.example', token, lockDir: null, runRoot, stepRoot, only: [PROFILE_STUB_HARNESS], once, pollIdleMs: 50,
        log: () => {}, fetchImpl, clock: now, signal: stopping.signal,
      }));
    } finally {
      clearTimeout(bound);
      onClaim = null;
    }
  };
  const outbox = () => {
    const dir = outboxDir(stepRoot, 'https://deployment.example');
    return existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : [];
  };
  const stored = () => e.sqlite.query(`SELECT seq, call_id AS callId, kind, tool, target, outcome FROM agent_run_steps WHERE run_id = 'run_steps' ORDER BY seq`).all();
  return {
    e, sent, attach, outbox, stored, runRoot, stepRoot, server, token, now, closed, deliveryTicks: () => deliveryTicks,
    refuse: (on: boolean) => { refuseSteps = on; }, advertise: (on: boolean) => { advertising = on; },
  };
}

const STEPS = [
  { seq: 0, callId: 'tu_1', kind: 'read', tool: 'Read', target: 'README.md', outcome: 'ok' },
  { seq: 1, callId: 'tu_2', kind: 'command', tool: 'Bash', target: 'git log -1', outcome: 'ok' },
];

describe('a step log on its way to the Deployment', () => {
  it('outlives the run\'s scratch directory and a worker that stopped before sending it, and is sent again byte for byte, once', async () => {
    const w = await wire();
    w.refuse(true);
    expect((await w.attach(true)).driven).toBe(1);
    // The run ended and its scratch directory is gone; the log waits on disk, and nothing of it reached the Deployment.
    expect(readdirSync(w.runRoot).filter((name) => name.startsWith('run_steps-'))).toEqual([]);
    expect(w.stored()).toEqual([]);
    const [file] = w.outbox();
    const entry = JSON.parse(readFileSync(file!, 'utf8')) as StepOutboxEntry;
    expect(entry).toMatchObject({ runId: 'run_steps', acked: 0 });
    expect(entry.pages).toHaveLength(1);

    // A worker started again sends the same bytes, before it claims anything.
    w.refuse(false);
    w.sent.length = 0;
    await w.attach(false);
    const delivered = w.sent.filter((s) => s.path === '/worker/steps').map((s) => s.body);
    expect(delivered).toEqual(entry.pages);
    expect(w.sent.findIndex((s) => s.path === '/worker/steps')).toBeLessThan(w.sent.findIndex((s) => s.path === '/worker/claim'));
    expect(w.stored()).toEqual(STEPS);
    expect(w.outbox()).toEqual([]);

    // A page sent again, as one whose acknowledgement never arrived is, stores nothing twice.
    const again = await w.server.handleRequest(new Request('https://deployment.example/worker/steps', {
      method: 'POST', headers: { ...deploymentScopedHeaders({ token: w.token }), 'content-type': 'application/json' }, body: entry.pages[0],
    }), w.e.serverEnv);
    expect(await again.json() as Record<string, unknown>).toEqual({ persisted: true, stored: true, landed: 0 });
    expect(w.stored()).toEqual(STEPS);
  });

  it('drops a log the Deployment refuses with a code, and the next log is still delivered', async () => {
    const w = await wire();
    // A page no Deployment takes: its tool is not an identifier, which the Deployment refuses as a parse.
    const refused = writeStepOutbox(w.stepRoot, {
      serverUrl: 'https://deployment.example', projectId: 'proj_1', runId: 'run_refused', attemptId: 'mt_refused', createdAt: Date.now() - 1_000,
      steps: [{ seq: 0, callId: 'c0', kind: 'read', tool: 'Read loop.ts', target: 'a.ts', outcome: 'ok', exitCode: null, startedAt: 1, endedAt: 2 }],
      overflow: 0, unrecognized: { total: 0, shapes: {} },
    });
    const refusedBody = (JSON.parse(readFileSync(refused, 'utf8')) as StepOutboxEntry).pages[0];
    expect((await w.attach(true)).driven).toBe(1);
    expect(w.sent.filter((s) => s.path === '/worker/steps').map((s) => s.body === refusedBody)).toEqual([true, false]);
    expect(existsSync(refused)).toBe(false);
    expect(w.stored()).toEqual(STEPS);
    expect(w.outbox()).toEqual([]);
  });
});

describe('command payloads through the worker and Deployment', () => {
  it('keeps slash-bearing payloads out of the durable outbox and server rows while retaining a declared file path', async () => {
    const cases = CORPUS.filter((leak) => leak.secrets.some((secret) => secret === 'private/customer-note' || secret === 'customer-note.json'));
    const kept = ['ls -l /etc', 'rg --files src/', 'ls -lh src/', 'rg -e public src/'];
    const shapes = ['ls -l /etc', 'rg --files src/', 'ls -lh src/', 'rg -e … src/'];
    const commands = [...cases.map((leak) => leak.command), ...kept];
    const lines = commands.flatMap((command, i) => [
      JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `payload_${i}`, name: 'Bash', input: { command } }] } }),
      JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `payload_${i}`, content: 'fixture output' }] } }),
    ]);
    const w = await wire({ lines });
    try {
      w.refuse(true);
      expect((await w.attach(true)).driven).toBe(1);
      const [file] = w.outbox();
      expect(file).toBeDefined();
      const artifact = readFileSync(file!, 'utf8');
      for (const leak of cases) for (const secret of leak.secrets) expect(artifact).not.toContain(secret);
      for (const shape of shapes) expect(artifact).toContain(shape);
      w.refuse(false);
      await w.attach(false);
      const rows = JSON.stringify(w.stored());
      for (const leak of cases) for (const secret of leak.secrets) expect(rows).not.toContain(secret);
      for (const shape of shapes) expect(rows).toContain(shape);
      expect(w.outbox()).toEqual([]);
    } finally { w.e.sqlite.close(); }
  }, 20_000);
});
