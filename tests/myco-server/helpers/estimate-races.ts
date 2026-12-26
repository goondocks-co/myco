import { ESTIMATE_PUBLISH_PAGE, estimateForClaim, estimateRefreshDue, refreshEstimates } from '@myco-server-worker/core/budget-estimates.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { completeBudgetMigration } from '@myco-server-worker/db/meta/budget-activation.js';
import { createProject } from '@myco-server-worker/db/storage/projects.js';
import type { ExecutionProfile } from '@goondocks/myco-shared/execution-profile';
import { issueMemberToken } from './member-token.js';
import { check, equal, lockstep, MACHINE, MEMBER, seedDeployment, sweep } from './store-race.js';

/** The budget estimator's refresh racing a restore of the attempts it reads, and racing another refresh. */

const PROFILE: ExecutionProfile = { tier: 'low', model: 'gpt-fixture', effort: 'low', sources: { tier: 'task', model: 'configured' } };
const TASK = 'title-summary';
const ACTIVATED = 1_000_000;

async function estimator(db: RelationalStore) {
  await seedDeployment(db);
  const { tokenId } = await issueMemberToken(db, { memberId: MEMBER, machineId: MACHINE }, ACTIVATED);
  await db.prepare("INSERT INTO agents(id,name,source,enabled,created_at) VALUES ('myco-agent','Agent','built-in',1,0)").run();
  check((await completeBudgetMigration(db, ACTIVATED)).active === true, 'the budget governor activates');
  let at = ACTIVATED;
  return {
    /** A settled, priced attempt of its own run, as a worker leaves one. */
    settle: async (project: string, run: string, claimedAt: number, cost: number) => {
      await db.batch([
        db.prepare(`INSERT INTO agent_runs(project_id,id,agent_id,task,status,started_at,completed_at,dispatched_by,cost_usd,origin)
          VALUES (?1,?2,'myco-agent',?3,'completed',?4,?4,?5,?6,'automatic')`).bind(project, run, TASK, claimedAt, tokenId, cost),
        db.prepare(`INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,claimed_at,estimate_usd,cost_usd,cost_source,profile_json)
          VALUES (?1,?2,?2,?3,?4,0.1,?5,'actual',?6)`).bind(project, run, tokenId, claimedAt, cost, JSON.stringify({ harness: 'codex', profile: PROFILE })),
      ]);
    },
    estimate: async (project: string) => (await estimateForClaim(db, project, TASK, 'codex', PROFILE)).estimate,
    /** Moves the clock to the next instant the estimator calls a refresh due. */
    due: async () => { while (!(await estimateRefreshDue(db, at))) at += 60_000; return at; },
    refresh: (s: RelationalStore) => refreshEstimates(s, at),
    finish: async () => { while ((await refreshEstimates(db, at)).more) { /* the rest of the cycle */ } },
  };
}

const refreshRefreshRaces = async (db: RelationalStore): Promise<void> => {
  const e = await estimator(db);
  // Three pages of attempts, the first published before the race, so the racing refreshes contend for one held page.
  const attempts = 2 * ESTIMATE_PUBLISH_PAGE + 8;
  const settleAll = async (project: string) => {
    check(await createProject(db, project, project, 0), 'the Project is created');
    for (let i = 1; i <= attempts; i += 1) await e.settle(project, `${project}-${i}`, ACTIVATED + i, i);
  };
  await settleAll('alone');
  await e.due();
  await e.finish();
  const alone = await e.estimate('alone');
  const raced = async (project: string, at: string) => {
    await e.finish();
    equal(await e.estimate(project), alone, `two racing refreshes publish the estimate one refresh alone publishes (${at})`);
  };
  const start = async (run: number) => {
    await settleAll(`race-${run}`);
    await e.due();
    check((await e.refresh(db)).more, 'the first page is published and more remain');
  };
  for (const order of [0, 1]) {
    await start(100 + order);
    await lockstep(db, e.refresh, e.refresh);
    await raced(`race-${100 + order}`, `alternating, order ${order}`);
  }
  await sweep(db, { before: start, left: () => e.refresh, right: () => e.refresh, after: (run, _, at) => raced(`race-${run}`, at) });
};

export const ESTIMATE_RACES: Record<string, (db: RelationalStore) => Promise<void>> = {
  'two racing refreshes publish the estimate one refresh alone publishes': refreshRefreshRaces,
};
