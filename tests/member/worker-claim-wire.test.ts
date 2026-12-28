import { runningEnv as sqliteEnv } from '../myco-server/helpers/running-env.js';
/**
 * The shipped worker against the real server pipeline.
 *
 * Every other worker test stubs `fetchImpl` with a hand-written answer, which
 * proves what the loop does with an answer and nothing about whether a
 * Deployment would give it one: a worker that declared no member protocol was
 * answered 409 by every Deployment and passed every one of those tests. So the
 * fetch here IS the server — `createServer(...).handleRequest` over the same
 * SQLite-backed fixture `tests/myco-server/worker-routes.test.ts` boots — and
 * the protocol window, the credential, the machine identity and the
 * runner authority check all run on each request the worker actually sends.
 *
 * Stubs on PATH let the worker claim, drive and end a run without a real agent.
 * Nothing here reaches the network.
 *
 * Two things keep a failure legible rather than a timeout: the detection the
 * worker's offer is built from is asserted before anything is claimed, and the
 * attachment is bounded by a signal of this test's own. A worker that cannot
 * claim polls by design, so without the bound an unoffered harness reads as a
 * hung test with no output at all.
 */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from "../support/fenced-fs.mjs";
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runWorker, type WorkerOutcome } from '@myco/runner/loop.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { runnerCredential } from '../myco-server/helpers/worker-principal.js';
import { RUN_CLOSE_ERROR } from '@myco-server-worker/core/reader-codes.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { turnOnGatedCapabilities } from '../myco-server/helpers/fixtures.ts';
import { PROFILE_STUB_DETECTED, PROFILE_STUB_HARNESS, stubProfileHarness } from '../helpers/stub-profile-harness.ts';
import { withRunMcp } from '../helpers/run-mcp-fetch.ts';

const NOW = 1_800_000_000_000;
const PROJECT_ID = 'proj_1';
/** Well under the per-test timeout, so a worker that cannot claim fails with its own log rather than with a timeout. */
const ATTACH_BOUND_MS = 10_000;

async function rig(before: (path: string, n: number) => Response | null = () => null) {
  const e = sqliteEnv({ workerLogin: true });
  expect(await settingsWriter(e.db).setLeaf('agent.tasks',{'title-summary':{reasoningLevel:'default'}},'fixture',NOW))
    .toEqual({applied:true});
  turnOnGatedCapabilities(e.sqlite, [PROJECT_ID]);
  // `createServer` takes the source identity as a dependency, so the edge header
  // a deployed Worker reads is supplied here instead of stamped on the worker's
  // own requests: nothing a worker sends is invented by this fixture.
  const server = createServer({ now: () => Date.now(), sourceOf: () => '1.2.3.4', fetchImpl: (input, init) => fetch(input, init) });
  const sent: Array<{ path: string; protocol: string | null; body: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(typeof input === 'string' || input instanceof URL ? String(input) : input.url, init);
    const path = new URL(request.url).pathname;
    sent.push({ path, protocol: request.headers.get('x-myco-protocol'), body: await request.clone().text() });
    // A fault standing in front of the Deployment, answered before it: the
    // Deployment itself is still the thing every other request reaches.
    return before(path, sent.filter((s) => s.path === path).length) ?? await server.handleRequest(request, e.serverEnv);
  }) as unknown as typeof fetch;

  const runner = async () => (await runnerCredential(e.db, 'fixture-runner', NOW)).token;
  let queuedAt = NOW;
  const queueRun = (id: string) => {
    e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
    e.sqlite.run(
      `INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec, run_context, instruction)
       VALUES (?, ?, 'myco-agent', 'title-summary', 'queued', ?, 'worker', ?, ?, 'do it')`,
      [PROJECT_ID, id, queuedAt++, JSON.stringify({ serverUrl: 'https://s', params:{session_id:'wire-session',mode:'claim'}, actor: 'deployment', timeoutSeconds: 300 }), JSON.stringify({ timeoutSeconds: 300 })],
    );
  };
  const runRow = (id: string) => e.sqlite.query(`SELECT status, harness, error FROM agent_runs WHERE id = ?`).get(id) as { status: string; harness: string | null; error: string | null } | null;

  /** Attach a worker, bounded by this test's own signal, and answer what it did with the lines it logged. */
  const attach = async (
    token: string,
    opts: { once?: boolean; stopping?: AbortController; only?: string; clock?: () => number; wait?: (ms: number) => Promise<void> } = {},
  ): Promise<WorkerOutcome & { lines: string[] }> => {
    const lines: string[] = [];
    const stopping = opts.stopping ?? new AbortController();
    const bound = setTimeout(() => { stopping.abort(); }, ATTACH_BOUND_MS);
    const runRoot = mkdtempSync(join(tmpdir(), 'myco-wire-runs-'));
    try {
      // The driver lists the run's tools over the run's credential before it
      // opens a session, from the same Deployment.
      const outcome = await withRunMcp('https://deployment.example', (request) => server.handleRequest(request, e.serverEnv), () => runWorker({
        serverUrl: 'https://deployment.example',
        token,
        lockDir: null,
        runRoot,
        only: [opts.only ?? PROFILE_STUB_HARNESS],
        once: opts.once ?? true,
        pollIdleMs: 50,
        log: (line) => { lines.push(line); },
        fetchImpl,
        signal: stopping.signal,
        clock: opts.clock, wait: opts.wait,
      }));
      return { ...outcome, lines };
    } finally {
      clearTimeout(bound);
      rmSync(runRoot, { recursive: true, force: true });
    }
  };
  return { e, runner, queueRun, runRow, attach, sent };
}

/** A worker clock that moves only when the worker waits, by exactly what it waits. */
const fakeTime = (now = Date.now(), waits: number[] = []) => ({ waits, clock: () => now, wait: async (ms: number) => { waits.push(ms); now += ms; } });
const unavailableFor = (seconds: number) => Response.json({ error: 'unavailable' }, { status: 503, headers: { 'retry-after': String(seconds) } });

/** One queued run driven to its end, each `/worker/end` answered by `fault` where it answers, and the end bodies sent. */
async function endFaulted(id: string, fault: (n: number) => Response | null) {
  expect(stubProfileHarness()).toEqual(PROFILE_STUB_DETECTED);
  const time = fakeTime();
  const r = await rig((path, n) => path === '/worker/end' ? fault(n) : null);
  r.queueRun(id);
  const attached = await r.attach(await r.runner(), time);
  return { r, time, attached, ends: r.sent.filter((s) => s.path === '/worker/end').map((s) => s.body) };
}

/** A failure that names what the worker did and said, so a stalled attachment is readable without a rerun. */
function reportOf(what: string, attached: WorkerOutcome & { lines: string[] }, paths: string[]): string {
  return `${what}: drove ${attached.driven}, refused ${String(attached.refused)}`
    + `\n  asked: ${paths.join(', ') || '(nothing)'}`
    + `\n  worker log:\n${attached.lines.map((l) => `    ${l}`).join('\n') || '    (nothing)'}`;
}

describe('a worker on the real claim wire', () => {
  it('drives an approved runner’s claim to completion', async () => {
    const argumentsFile = join(removeWhenTestsEnd(mkdtempSync(join(tmpdir(), 'myco-wire-argv-'))), 'argv.txt');
    expect(stubProfileHarness({ argumentsFile })).toEqual(PROFILE_STUB_DETECTED);
    const r = await rig();
    const admin = await r.runner();
    r.queueRun('run_wire');

    const attached = await r.attach(admin);
    const paths = r.sent.map((s) => s.path);
    // Claimed, driven and ended — through the pipeline that refuses a request
    // declaring no protocol. A worker whose headers carry none never gets here.
    if (attached.driven !== 1 || attached.refused !== null) throw new Error(reportOf('the worker drove no run', attached, paths));
    expect(attached.lines.some((l) => l.startsWith('claimed run_wire'))).toBe(true);
    // A run that reads no source is offered none of the harness's own tools, only its server's.
    const argv = readFileSync(argumentsFile, 'utf8').split('\n');
    expect(argv[argv.indexOf('--tools') + 1]).toBe('');
    expect(argv.slice(argv.indexOf('--allowedTools'))).toEqual(['--allowedTools', 'mcp__myco', '']);
    // The row reached a terminal status over the wire. It is `failed` rather than
    // `completed` on the Deployment's own judgement: the stub ends its turn
    // without calling back, and a titling run owes a report and a title.
    expect(r.runRow('run_wire')).toEqual({ status: 'failed', harness: PROFILE_STUB_HARNESS, error: RUN_CLOSE_ERROR });
    // The worker reported what the harness did; the Deployment recorded what the
    // task left behind. A worker that logged only its own report would show a
    // clean drive against a run the Deployment failed, so it says both.
    expect(attached.lines).toContain('reported run_wire as completed; the Deployment recorded it failed');
    // Every request the worker made declared the protocol: the header is on the
    // claim and on the end, not only on the first call.
    expect(paths).toEqual(['/runners/contact', '/worker/claim', '/worker/end', '/worker/steps']);
    expect([...new Set(r.sent.map((s) => s.protocol))]).toEqual(['1']);
  }, 30_000);

  it('rides out a Deployment restart: a 503 keeps it polling, and the next claim is taken', async () => {
    expect(stubProfileHarness()).toEqual(PROFILE_STUB_DETECTED);
    // A Deployment coming back up answers 503 with a retry-after. That is the
    // shape a restart has, and it must not end an attachment: the worker that
    // treated it as a refusal would detach from a Deployment that was about to
    // serve it. Only the first claim is faulted; the Deployment answers the rest.
    // The worker waits out the retry-after before it asks again: its clock moves only when it waits.
    const time = fakeTime();
    const r = await rig((path, n) => path === '/worker/claim' && n === 1 ? unavailableFor(60) : null);
    const admin = await r.runner();
    r.queueRun('run_after_503');

    const attached = await r.attach(admin, time);
    expect(time.waits).toEqual([60_000]);
    const paths = r.sent.map((s) => s.path);
    if (attached.driven !== 1 || attached.refused !== null) throw new Error(reportOf('a 503 ended the attachment', attached, paths));
    expect(r.runRow('run_after_503')).toEqual({ status: 'failed', harness: PROFILE_STUB_HARNESS, error: RUN_CLOSE_ERROR });
    // Two claims: the faulted one and the one that was answered, then its end and step log. The model list it reports beside them is its own.
    expect(paths.filter((path) => path !== '/worker/models')).toEqual(['/runners/contact', '/worker/claim', '/runners/contact', '/worker/claim', '/worker/end', '/worker/steps']);
    expect(attached.lines.filter((l) => l.includes('cannot reach'))).toHaveLength(1);
    expect(attached.lines.filter((l) => l.includes('again'))).toHaveLength(1);
  }, 30_000);

  it('keeps a finished run\'s report across 503s and sends the same report until the Deployment takes it', async () => {
    const { r, time, attached, ends } = await endFaulted('run_kept', (n) => n <= 2 ? unavailableFor(5) : null);
    expect({ ends: ends.length, bodies: new Set(ends).size, waits: time.waits }).toEqual({ ends: 3, bodies: 1, waits: [5_000, 5_000] });
    expect({ row: r.runRow('run_kept'), said: attached.lines.filter((l) => l.startsWith('reported run_kept')) }).toEqual({ row: { status: 'failed', harness: PROFILE_STUB_HARNESS, error: RUN_CLOSE_ERROR }, said: ['reported run_kept as completed; the Deployment recorded it failed'] });
  }, 30_000);

  it('lists its harness\'s models for a Deployment that stores them, and the next claim records what the requested alias resolves to', async () => {
    expect(stubProfileHarness()).toEqual(PROFILE_STUB_DETECTED);
    const stopping = new AbortController();
    let listing = true;
    let reported = false;
    const r = await rig((path) => {
      if (!listing) return null;
      if (path === '/runners/contact' && reported) stopping.abort();
      if (path === '/worker/models') reported = true;
      if (path === '/worker/claim') return Response.json({ persisted: true, claimed: false, reason: 'no_work', pollAfterMs: 1 });
      return null;
    });
    const admin = await r.runner();
    const attached = await r.attach(admin, { once: false, stopping });
    if (!reported) throw new Error(reportOf('the worker reported no models', attached, r.sent.map((s) => s.path)));
    const rows = r.e.sqlite.query(`SELECT harness, catalog FROM runner_model_catalogs`).all() as Array<{ harness: string; catalog: string }>;
    // `default` is no model id Claude Code's settings accept, so it is not offered.
    expect(rows.map((row) => ({ harness: row.harness, models: JSON.parse(row.catalog).models }))).toEqual([{ harness: 'claude-code', models: [
      { id: 'sonnet', label: 'Sonnet 5.5', resolvesTo: 'claude-sonnet-5-5', efforts: ['low', 'medium', 'high'] },
      { id: 'claude-opus-5-5', label: 'Opus 5.5' },
    ] }]);

    listing = false;
    r.queueRun('run_alias');
    expect(await r.attach(admin)).toMatchObject({ driven: 1, refused: null });
    const stored = r.e.sqlite.query(`SELECT execution_overrides, usage_data FROM agent_runs WHERE id = 'run_alias'`).get() as { execution_overrides: string; usage_data: string };
    expect(JSON.parse(stored.execution_overrides).requested).toMatchObject({ model: 'sonnet', resolvesTo: 'claude-sonnet-5-5' });
    const identity = JSON.parse(stored.usage_data).identity as { primary: { model: string }; warnings?: string[] };
    expect({ model: identity.primary.model, mismatch: (identity.warnings ?? []).includes('model_mismatch') }).toEqual({ model: 'claude-sonnet-5-5', mismatch: false });
    r.e.sqlite.close();
  }, 30_000);
});
