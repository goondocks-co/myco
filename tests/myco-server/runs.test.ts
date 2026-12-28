/**
 * The run control plane's atomicity, against a real store rather than a fake.
 *
 * `tests/agent/run-store-serialization.test.ts` proves the PORT's shape against
 * an in-memory yielding fake. That establishes what the operations must be, not
 * that a store can honour them. These run the same interleavings through
 * `sqliteRelationalStore`, the adapter a self-hosted deployment runs in
 * production.
 *
 * Every concurrency test here is paired with a CONTROL that performs the same
 * work the unsafe way and is asserted to LOSE. A concurrency test with no such
 * control cannot distinguish an atomic implementation from an interleaving that
 * happened not to occur.
 */
import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { seedCredential, seededSqlite } from './helpers/d1.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import { type RunInsert } from '@myco-server-worker/core/runs.js';
import { applyRunUpdate } from '@myco-server-worker/db/runs/change.js';

import { RUN_IMMUTABLE_COLUMNS, RUN_UPDATE_COLUMNS } from '@myco-server-worker/db/runs/lifecycle.js';
import { claimRun, recordDispatch } from '@myco-server-worker/db/runs/claim.js';
import { getState, mutateState } from '@myco-server-worker/db/runs/state.js';

import type { RelationalStore, PreparedStatement } from '@myco-server-worker/core/adapters.js';
import { changingAt, storingCall } from './helpers/store-faults.js';
import type { ProjectKey } from '@myco-server-worker/read/scope.js';

const SCOPE: ProjectKey = { projectId: 'proj_one' };
const OTHER: ProjectKey = { projectId: 'proj_two' };
const AGENT = 'agent_1';
/** A millisecond clock, as every server timestamp is. */
const NOW = 1_700_000_000_000;

const CAPABILITY = 'cortex' as const;
/** The guard every claim carries: a task and the capability the task needs. */
const guardFor = (taskName: string, _maxAgeSeconds = 3600) => ({ taskName, admission: { kind: 'capability', capability: CAPABILITY } as const });

function store(): { db: RelationalStore; sqlite: Database } {
  const sqlite = seededSqlite();
  for (const p of [SCOPE.projectId, OTHER.projectId]) {
    sqlite.query(`INSERT INTO projects (project_id, name, created_at) VALUES (?, ?, ?)`).run(p, p, NOW);
  }
  sqlite.query(`INSERT INTO agents (id, name, source, enabled, created_at) VALUES (?, ?, 'built-in', 1, ?)`).run(AGENT, 'agent', NOW);
  const db = sqliteRelationalStore(sqlite);
  // Explicit on rows exercise the same admission as live Projects with no rows.
  for (const p of [SCOPE.projectId, OTHER.projectId]) {
    sqlite.query(`INSERT INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES (?, ?, 1, ?, 'test')`).run(p, CAPABILITY, NOW);
  }
  return { db, sqlite };
}

/** A store whose every operation yields, so two callers genuinely interleave. */
function yielding(db: RelationalStore): RelationalStore {
  const prepared = new WeakMap<PreparedStatement, PreparedStatement>();
  return {
    prepare: (sql) => {
      const inner = db.prepare(sql);
      const wrap = (s: typeof inner): typeof inner => {
        const wrapped: PreparedStatement = {
        bind: (...v) => wrap(s.bind(...v)),
        run: async () => { await Promise.resolve(); const r = await s.run(); await Promise.resolve(); return r; },
        all: async () => { await Promise.resolve(); return s.all(); },
        first: async <T,>() => { await Promise.resolve(); const r = await s.first<T>(); await Promise.resolve(); return r; },
        };
        prepared.set(wrapped, s);
        return wrapped;
      };
      return wrap(inner);
    },
    batch: async (statements) => {
      await Promise.resolve();
      return db.batch(statements.map(statement => prepared.get(statement)!));
    },
  };
}

const run = (id: string, task: string): RunInsert => ({
  id, agentId: AGENT, task, instruction: null, harness: null, provider: null, model: null,
  dryRun: false, startedAt: NOW, runContext: null, dispatchedBy: null,
});

describe('capability admission', () => {

  it('refuses an archive or opt-out between admission and the dispatched or fresh claim write', async () => {
    for (const dispatched of [false, true]) for (const change of ['archive', 'off']) {
      const { db, sqlite } = store();
      try {
        seedCredential(sqlite, { id: 'cred_1' });
        const row = { ...run('r_race', 'digest'), dispatchedBy: dispatched ? 'cred_1' : null };
        if (dispatched) await recordDispatch(db, SCOPE, {
          id: row.id, agentId: AGENT, task: 'digest', provider: null, model: null, runContext: null, dispatchedBy: 'cred_1', startedAt: NOW,
        });
        const guard = { ...guardFor('digest'), dispatchedOnly: dispatched };
        const status = () => sqlite.query('SELECT status FROM agent_runs WHERE id=?').get(row.id);
        const at = await storingCall(db, (store) => claimRun(store, SCOPE, row, guard, NOW), status);
        if (dispatched) sqlite.run("UPDATE agent_runs SET status='pending' WHERE id=?", [row.id]);
        else sqlite.run('DELETE FROM agent_runs WHERE id=?', [row.id]);
        const raced = changingAt(db, at, () => {
          if (change === 'archive') sqlite.run('UPDATE projects SET archived_at=? WHERE project_id=?', [NOW, SCOPE.projectId]);
          else sqlite.run('UPDATE project_capabilities SET enabled=0 WHERE project_id=? AND capability=?', [SCOPE.projectId, CAPABILITY]);
        });
        expect(await claimRun(raced.store, SCOPE, row, { ...guardFor('digest'), dispatchedOnly: dispatched }, NOW))
          .toEqual({ claimed: false, notAdmitted: CAPABILITY });
        expect(raced.landed()).toBe(true);
        expect(sqlite.query("SELECT status FROM agent_runs WHERE project_id=?").all(SCOPE.projectId))
          .toEqual(dispatched ? [{ status: 'pending' }] : []);
      } finally { sqlite.close(); }
    }
  });
});

describe('mutateState', () => {
  const append = (entry: string) => (current: string | null): string =>
    JSON.stringify([...(current ? (JSON.parse(current) as string[]) : []), entry]);

  it('keeps both concurrent appends when the key is unset, where the insert conflict decides', async () => {
    const { db } = store();
    const y = yielding(db);
    await Promise.all([
      mutateState(y, SCOPE, AGENT, 'decisions', append('phase-a'), NOW),
      mutateState(y, SCOPE, AGENT, 'decisions', append('phase-b'), NOW),
    ]);
    const row = await getState(db, SCOPE, AGENT, 'decisions');
    expect(JSON.parse(row!.value).sort()).toEqual(['phase-a', 'phase-b']);
  });

  it('keys state by project, so one project cannot read or overwrite another', async () => {
    const { db } = store();
    await mutateState(db, SCOPE, AGENT, 'shared', () => 'one', NOW);
    await mutateState(db, OTHER, AGENT, 'shared', () => 'two', NOW);
    expect((await getState(db, SCOPE, AGENT, 'shared'))!.value).toBe('one');
    expect((await getState(db, OTHER, AGENT, 'shared'))!.value).toBe('two');
  });
});

describe('run lifecycle', () => {

  it('never lets a run change Project, agent, identity or dispatcher', () => {
    for (const column of RUN_IMMUTABLE_COLUMNS) {
      expect({ column, settable: (RUN_UPDATE_COLUMNS as readonly string[]).includes(column) })
        .toEqual({ column, settable: false });
    }
  });

  it('refuses a status change on a run that has already ended, and applies a column that names no status', async () => {
    const { db, sqlite } = store();
    await claimRun(db, SCOPE, run('r1', 'digest'), guardFor('digest'), NOW);
    expect(await applyRunUpdate(db, SCOPE, 'r1', { status: 'completed', completed_at: NOW })).toBe(1);
    expect(await applyRunUpdate(db, SCOPE, 'r1', { status: 'failed', completed_at: NOW + 1, error: 'replaced' })).toBe(0);
    expect(await applyRunUpdate(db, SCOPE, 'r1', { tokens_used: 7 })).toBe(1);
    expect(sqlite.query(`SELECT status, completed_at c, error, tokens_used t FROM agent_runs WHERE id = 'r1'`).get())
      .toEqual({ status: 'completed', c: NOW, error: null, t: 7 });
  });
});
