import { describe, expect, it } from 'bun:test';
import { storedConnection, UNSIGNED_APP } from './helpers/github-app.js';
import { sqliteEnv } from './helpers/fixtures.js';

import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { claimNextRun, dispatchTask } from '@myco-server-worker/core/harness.js';
import { TITLING_TASK } from '@myco-server-worker/core/task-catalogue.js';
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { offeredHarness } from './helpers/offered-harness.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';

/** A Deployment whose App key is configured, so code tasks are ready wherever a connection is stored. */
const appEnv = () => { const f = sqliteEnv({ workerLogin: true }); Object.assign(f.env, UNSIGNED_APP); return f; };

const NOW = 1_800_000_000_000;
const OFFERED = [offeredHarness('claude-code')];

describe('default-on task enforcement', () => {
  it('refuses archive and opt-out races at the atomic queue write for code-map and capture tasks', async () => {
    for (const [task, change] of [[MAP_TASK, 'archive'], [MAP_TASK, 'off'], [TITLING_TASK, 'archive']] as const) {
      const { db, sqlite, serverEnv } = appEnv();
      try {
        sqlite.run(...storedConnection('proj_1'));
        let changed = false;
        const interleaved = {
          ...serverEnv,
          db: {
            prepare: (sql: string) => {
              if (!changed && sql.startsWith('INSERT INTO agent_runs') && sql.includes("'queued'")) {
                changed = true;
                if (change === 'archive') sqlite.run("UPDATE projects SET archived_at=? WHERE project_id='proj_1'", [NOW]);
                else sqlite.run("INSERT INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'canopy', 0, ?, 'test')", [NOW]);
              }
              return db.prepare(sql);
            },
            batch: db.batch,
          },
        };
        expect(await dispatchTask(interleaved, task, 'proj_1', { serverUrl: 'https://s', actor: 'test' }, NOW))
          .toEqual(change === 'archive' ? { dispatched: false, refusal: 'unknown_project' } : { dispatched: false, refusal: 'capability_off', capability: 'canopy' });
        expect(changed).toBe(true);
        expect(sqlite.query('SELECT COUNT(*) AS n FROM agent_runs').get()).toEqual({ n: 0 });
      } finally { sqlite.close(); }
    }
  });

  it('skips an archived title at the queue head and claims later live work', async () => {
    const { db, sqlite, serverEnv } = appEnv();
    try {
      await ensureMember(db, 'mem_worker', NOW, 'admin', 'test');
      const credential = await runnerCredential(db, 'm1', NOW);
      for (const [index, projectId] of ['proj_1', 'proj_2'].entries()) {
        sqlite.run("INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES (?, ?, 'm1', ?, ?, ?)", [projectId, 's_' + projectId, credential.tokenId, NOW, NOW]);
        expect(await dispatchTask(serverEnv, TITLING_TASK, projectId, { serverUrl: 'https://s', actor: 'test', params: { session_id: 's_' + projectId, mode: 'claim' } }, NOW + index))
          .toMatchObject({ dispatched: true, queued: true });
      }
      sqlite.run("UPDATE projects SET archived_at=? WHERE project_id='proj_1'", [NOW]);
      expect(await claimNextRun(serverEnv, { principal: runnerWorker(credential.tokenId, 'm1'), harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: NOW + 1 }))
        .toMatchObject({ claimed: true, run: { projectId: 'proj_2' } });
      expect(sqlite.query("SELECT status FROM agent_runs WHERE project_id='proj_1'").get()).toEqual({ status: 'skipped' });
    } finally { sqlite.close(); }
  });
});
