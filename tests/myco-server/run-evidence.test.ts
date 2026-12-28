import { describe, expect, it } from 'bun:test';
import { createHash } from 'node:crypto';

import { getRun } from '@myco-server-worker/db/runs/lifecycle.js';

import { runningEnv as sqliteEnv } from './helpers/running-env.js';

import { listReports, type ReportRow } from '@myco-server-worker/db/runs/evidence.js';
import { pruneTerminalRuns } from '@myco-server-worker/db/runs/retention.js';

import { storeStepPage } from '@myco-server-worker/db/runs/steps.js';

import { getRunDetail, getRunSteps, getRunCalls, listRuns } from '@myco-server-worker/read/runs.js';
import { listReportsWithBodies, moveRunBodies, runInstructionBody, RunNotFound, RUN_BODY_SETTLE_MS } from '@myco-server-worker/db/runs/bodies.js';
import { RUN_BODY_INLINE_BYTES } from '@myco-server-worker/db/runs/evidence-schema.js';
import { storedAudit } from '@myco-server-worker/core/run-audit.js';

import type { WorkerPrincipal } from '@myco-server-worker/core/worker-lease.js';
import type { StepPage } from '@goondocks/myco-shared/worker-steps';

const NOW = 4_000_000_000_000;
const SCOPE = { projectId: 'proj_1' };
const LONG_INSTRUCTION = 'read the prompts’ details\n'.repeat(1_000);
const LONG_DETAILS = 'd'.repeat(RUN_BODY_INLINE_BYTES + 10);
const LONG_AUDIT = JSON.stringify({ steps: Array.from({ length: 40 }, (_, i) => `step ${i} ${'x'.repeat(150)}`), reasoning: 'kept what mattered' });
const WORKER: WorkerPrincipal = { kind: 'member', tokenId: 'tok_1', machineId: 'm1', memberId: 'mem_1' } as unknown as WorkerPrincipal;

function fixture() {
  const e = sqliteEnv({ workerLogin: true });
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  const db = e.sqlite;
  db.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at, completed_at, queued_at, instruction, resumable)
    VALUES ('proj_1', 'run_1', 'myco-agent', 'extract-curate', 'completed', ?, ?, ?, ?, 0)`, [NOW - 2 * RUN_BODY_SETTLE_MS, NOW - RUN_BODY_SETTLE_MS - 10, NOW - 2 * RUN_BODY_SETTLE_MS, LONG_INSTRUCTION]);
  const insertReport = (details: string | null, audit: string | null) => db.run(`INSERT INTO agent_reports (project_id, run_id, agent_id, action, summary, details, audit, created_at)
    VALUES ('proj_1', 'run_1', 'myco-agent', 'extract', 'brief', ?, ?, ?)`, [details, audit, NOW - RUN_BODY_SETTLE_MS - 5]);
  db.run(`INSERT INTO agent_run_attempts (project_id, run_id, attempt_id, leased_by, claimed_at, owner_kind) VALUES ('proj_1', 'run_1', 'att_1', 'tok_1', ?, 'member')`, [NOW]);
  markReady(db);
  return { e, db, insertReport, env: e.serverEnv };
}

/** History older than this schema is counted by the catch-up; a fresh store has none, so its phases are finished. */
function markReady(db: { run(sql: string): unknown }) {
  db.run(`UPDATE projection_catchup SET done = 1 WHERE projection = 'run_evidence'`);
}

const page = (seqs: number[]): StepPage => ({
  attemptId: 'att_1', page: 1, pages: 1, total: 100, overflow: 0, unrecognized: { total: 0, shapes: {} },
  steps: seqs.map((seq) => ({ seq, callId: `c${seq}`, kind: 'read', tool: 'Read', target: 'f', outcome: 'ok', exitCode: null, startedAt: NOW + seq, endedAt: NOW + seq })),
} as StepPage);

const moved = (db: { query(sql: string): { get(...v: unknown[]): unknown; all(...v: unknown[]): unknown[] } }) =>
  db.query(`SELECT body_kind AS kind, item_id AS item, key, size FROM run_bodies ORDER BY body_kind, item_id`).all();

describe('a large body leaves its row only after a verified copy', () => {
  const ready = () => { const f = fixture(); f.insertReport(LONG_DETAILS, LONG_AUDIT); return f; };
  it('moves a settled instruction and report bodies, and serves their exact bytes from the blob', async () => {
    const { db, env } = ready();
    const result = await moveRunBodies(env, NOW);
    expect(result.changed).toBe(3);
    expect(moved(db).map((row: any) => row.kind)).toEqual(['instruction', 'report_audit', 'report_details']);
    expect(db.query(`SELECT instruction FROM agent_runs WHERE id = 'run_1'`).get()).toEqual({ instruction: null });
    expect(db.query(`SELECT details, audit FROM agent_reports`).get()).toEqual({ details: null, audit: null });
    expect(await runInstructionBody(env, SCOPE, 'run_1')).toBe(LONG_INSTRUCTION);
    const { reports } = await listReportsWithBodies(env, SCOPE, 'run_1');
    expect(reports[0]!.details).toBe(LONG_DETAILS);
    expect(reports[0]!.audit).not.toBeNull();
    expect(reports[0]!.audit).toEqual(storedAudit(LONG_AUDIT));
    // Moved bodies are named without a blob fetch on the row-only path.
    const held: ReportRow[] = (await listReports(env.db, SCOPE, 'run_1')).reports;
    expect(held[0]).toMatchObject({ details: null, audit: null, detailsMoved: true, auditMoved: true });
  });

  it('leaves the row and hands an upload to the release owner when the row changed before the fenced commit', async () => {
    const { db, env } = fixture();
    const original = env.blobs.put.bind(env.blobs);
    env.blobs.put = (async (...args: Parameters<typeof original>) => {
      const stored = await original(...args);
      db.run(`UPDATE agent_runs SET instruction = 'changed' WHERE id = 'run_1'`);
      return stored;
    }) as typeof env.blobs.put;
    const result = await moveRunBodies(env, NOW, 1);
    expect(result.changed).toBe(0);
    expect(db.query(`SELECT instruction FROM agent_runs WHERE id = 'run_1'`).get()).toEqual({ instruction: 'changed' });
    expect(moved(db)).toEqual([]);
    expect(db.query(`SELECT COUNT(*) AS n FROM blob_reservations`).get()).toEqual({ n: 0 });
    expect(db.query(`SELECT COUNT(*) AS n FROM object_releases WHERE kind = 'upload'`).get()).toEqual({ n: 1 });
  });

  it('keeps the row when the store does not return the bytes it was given', async () => {
    const { db, env } = fixture();
    const original = env.blobs.put.bind(env.blobs);
    env.blobs.put = (async (key, value, options) => {
      await original(key, new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('other')); c.close(); } }), { ...options, size: 5, sha256: undefined });
      return { key, size: options?.size ?? 0, durable: true } as never;
    }) as typeof env.blobs.put;
    expect((await moveRunBodies(env, NOW, 1)).changed).toBe(0);
    expect(db.query(`SELECT instruction FROM agent_runs WHERE id = 'run_1'`).get()).toEqual({ instruction: LONG_INSTRUCTION });
    expect(moved(db)).toEqual([]);
    expect(db.query(`SELECT COUNT(*) AS n FROM object_releases WHERE kind = 'upload'`).get()).toEqual({ n: 1 });
  });
});

describe('a run retires in pages, and its parent goes last', () => {
  const left = (db: Parameters<typeof moved>[0]) => db.query(`SELECT (SELECT COUNT(*) FROM agent_run_steps) AS steps, (SELECT COUNT(*) FROM run_bodies) AS bodies, (SELECT COUNT(*) FROM agent_runs) AS runs, (SELECT COUNT(*) FROM run_retirements) AS marked, (SELECT COUNT(*) FROM blob_release_candidates) AS released`).get();

  it('keeps a retiring run\'s bodies until its evidence is gone, then releases them with the run, and stops', async () => {
    const { db, env, insertReport } = fixture();
    insertReport(LONG_DETAILS, null);
    db.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at, queued_at, resumable) VALUES ('proj_1', 'run_2', 'myco-agent', 'extract-curate', 'running', ${NOW}, ${NOW}, 0); INSERT INTO agent_run_attempts (project_id, run_id, attempt_id, leased_by, claimed_at, owner_kind) VALUES ('proj_1', 'run_2', 'att_2', 'tok_1', ${NOW}, 'member')`);
    await storeStepPage(env.db, SCOPE, 'run_1', page(Array.from({ length: 30 }, (_, i) => i)), WORKER, NOW);
    await moveRunBodies(env, NOW);
    await pruneTerminalRuns(env.db, NOW, 10, 20, NOW);
    expect(left(db)).toEqual({ steps: 10, bodies: 2, runs: 2, marked: 1, released: 0 });
    await pruneTerminalRuns(env.db, NOW, 10, 100, NOW);
    expect(left(db)).toEqual({ steps: 0, bodies: 0, runs: 1, marked: 0, released: 2 });
    expect(await pruneTerminalRuns(env.db, NOW, 10, 100, NOW)).toBe(0);
  });

  it('answers not found on every read that reaches a retiring run or its bodies', async () => {
    const { db, env } = fixture();
    await storeStepPage(env.db, SCOPE, 'run_1', page(Array.from({ length: 30 }, (_, i) => i)), WORKER, NOW);
    await moveRunBodies(env, NOW);
    await pruneTerminalRuns(env.db, NOW, 10, 5, NOW);
    expect(db.query(`SELECT COUNT(*) AS n FROM agent_runs`).get()).toEqual({ n: 1 });
    expect((await listRuns(env.db, SCOPE, NOW, 'viewer', { limit: 10 })).rows).toHaveLength(0);
    expect(await getRun(env.db, SCOPE, 'run_1')).toBeNull();
    expect(await getRunDetail(env.db, SCOPE, 'run_1', NOW, 'viewer')).toBeNull();
    expect(await getRunSteps(env.db, SCOPE, 'run_1', undefined)).toBeNull();
    expect(await getRunCalls(env.db, SCOPE, 'run_1')).toBeNull();
    await expect(runInstructionBody(env, SCOPE, 'run_1')).rejects.toBeInstanceOf(RunNotFound);
  });

  it('never leaves a run without its instruction while report bodies are released ahead of it', async () => {
    const { db, env, insertReport } = fixture();
    insertReport(LONG_DETAILS, LONG_AUDIT);
    await moveRunBodies(env, NOW);
    expect(moved(db).length).toBe(3);
    await pruneTerminalRuns(env.db, NOW, 10, 2, NOW);
    expect(db.query(`SELECT body_kind AS kind FROM run_bodies ORDER BY body_kind`).all()).toEqual([{ kind: 'instruction' }, { kind: 'report_details' }]);
    expect(left(db)).toMatchObject({ runs: 1, marked: 1 });
    await pruneTerminalRuns(env.db, NOW, 10, 100, NOW);
    expect(left(db)).toMatchObject({ runs: 0, bodies: 0, marked: 0 });
  });
});

describe('a body that cannot move', () => {
  const digestOf = (text: string) => createHash('sha256').update(text).digest('hex');
  function poisoned(env: ReturnType<typeof fixture>['env'], poison: string) {
    const real = env.blobs.put.bind(env.blobs);
    const state = { failing: true };
    env.blobs.put = ((key: string, ...rest: unknown[]) => state.failing && key.includes(digestOf(poison))
      ? Promise.reject(new Error('run_body_not_text')) : (real as (...a: unknown[]) => unknown)(key, ...rest)) as typeof env.blobs.put;
    return state;
  }
  const marks = (db: ReturnType<typeof fixture>['db']) => db.query(`SELECT run_id AS runId, body_kind AS kind, item_id AS item, failures, retry_at AS retryAt FROM run_body_failures`).all();

  it('holds back one report body without holding the other body of that report', async () => {
    const { db, env, insertReport } = fixture();
    insertReport(LONG_DETAILS, LONG_AUDIT);
    poisoned(env, LONG_DETAILS);
    expect((await moveRunBodies(env, NOW)).changed).toBe(2);
    expect(moved(db).map((row) => (row as { kind: string }).kind)).toEqual(['instruction', 'report_audit']);
    expect(await moveRunBodies(env, NOW)).toEqual({ changed: 0, more: false });
    expect(marks(db)).toMatchObject([{ kind: 'report_details', failures: 1 }]);
  });
});
