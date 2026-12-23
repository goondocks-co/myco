import { serverUpdatePolicy } from '@myco-server-worker/core/server-updates.js';
import { configuredCompletionProvider } from '@myco-server-worker/core/completion/configured-provider.js';
import { afterAll } from 'bun:test';
import { mkdtempSync, rmSync } from '../../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { type DeploymentTarget } from '@goondocks/myco-shared/settings-contract';
import { PROFILE_HARNESSES, CONFIGURABLE_PROFILE_HARNESSES, REASONING_TIERS, type ReasoningTier } from '@goondocks/myco-shared/execution-profile';
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import type { ServerEnv } from '@myco-server-worker/core/adapters.js';
import { createServer } from '@myco-server-worker/pipeline.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { serverEnvFromBunConfig } from '@myco-server-worker/platform/bun/env.js';
import { settingTexts } from '@myco-server-worker/core/settings.js';
import { budgetHeld } from '@myco-server-worker/db/runs/budget-policy.js';
import { completeBudgetMigration } from '@myco-server-worker/db/meta/budget-activation.js';
import { runScheduledTasks, decideTask } from '@myco-server-worker/core/scheduled-tasks.js';
import {
  scheduleLeaves,
  scheduledTasks,
  scheduleFor,
} from '@myco-server-worker/core/schedule-rules.js';
import { STAGING_RETENTION_JOB } from '@myco-server-worker/core/jobs.js';
import { taskFactsKey } from '@myco-server-worker/db/runs/task-facts.js';
import { backfillTitles } from '@myco-server-worker/core/titling.js';
import { dispatchTask, selectWorkerExecution } from '@myco-server-worker/core/harness.js';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import {
  CLAIM_SETTING_LEAVES,
  type OfferedHarness,
} from '@myco-server-worker/core/worker-selection.js';
import { composePromptContext, composeSessionContext, readRecallLeaves } from '@myco-server-worker/core/recall.js';
import { sessionWriteAdmission } from '@myco-server-worker/ingest/projections.js';
import { mapInputHash, readMapSettings } from '@myco-server-worker/core/canopy.js';
import { reconcileReleaseProvenance, releaseProvenance } from '@myco-server-worker/core/release-provenance.js';
import { agentRunRetention, JOB_IMPLEMENTATIONS } from '@myco-server-worker/core/jobs-run.js';
import { recoveryScheduleOf } from '@myco-server-worker/core/recovery-schedule.js';
import { retentionDecision } from '@myco-server-worker/core/backup-retention.js';
import { maintenanceDue } from '@myco-server-worker/core/store-maintenance.js';
import { readStorage } from '@myco-server-worker/core/storage-report.js';
import { sporeImportEnabled } from '@myco-server-worker/core/import-policy.js';
import { handleImportPlan } from '@myco-server-worker/api/import.js';
import { importPolicy } from '@myco-server-worker/core/import-policy.js';
import { readCredentialStatus } from '@myco-server-worker/core/deployment-status.js';
import { first } from '@myco-server-worker/db/index.js';
import { projectCreationAllowed } from '@myco-server-worker/db/storage/projects.js';
import { embeddingKeepsAwake } from '@myco-server-worker/core/embedding/jobs.js';
import { configuredEmbeddingProvider } from '@myco-server-worker/core/embedding/configured-provider.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { askAsMachine } from '../../myco-server/helpers/capture.js';
import { issueMemberToken } from '../../myco-server/helpers/member-token.js';
import { seededSqlite } from '../../myco-server/helpers/d1.js';
import { indexFixture } from '../../myco-server/helpers/vector-index.js';
import { insertFixtureEvents, publishFixture, memberPost, sqliteEnv } from '../../myco-server/helpers/fixtures.js';
import { asOwner, asOwnerPost, asOwnerPut, MEMBER_PRINCIPAL, OWNER_ENV, seedMemberRoleAccount } from '../../myco-server/helpers/owner.js';
import type { Database } from 'bun:sqlite';

const NOW = Date.now();
const DAY = 86_400_000;
const ORIGIN = 'https://s';
const WRAP = btoa('w'.repeat(32));

const temporary: string[] = [];
afterAll(() => { for (const dir of temporary) rmSync(dir, { recursive: true, force: true }); });
const scratch = (): string => { const dir = mkdtempSync(path.join(tmpdir(), 'myco-settings-contract-')); temporary.push(dir); return dir; };

/** One Deployment on one target: its environment, its store, and its own request handler. */
interface Rig {
  target: DeploymentTarget;
  env: ServerEnv;
  sqlite: Database;
  fetch(request: Request): Promise<Response>;
  /** Every release request the recovery producer receives. */
  prunes: unknown[];
}

/** The fake Workers AI binding: every model answers one vector. */
const workersAi = { run: async () => ({ data: [[1, 0]] }) };

function hosted(): { sqlite: Database; env: ServerEnv } {
  const e = sqliteEnv();
  return { sqlite: e.sqlite, env: serverEnvFromBindings({ ...e.env, ...OWNER_ENV, SECRET_WRAP_KEY: { get: async () => WRAP }, AI: workersAi, VECTORIZE: indexFixture() }, e.deferred) };
}

function selfHosted(): { sqlite: Database; env: ServerEnv } {
  const sqlite = seededSqlite();
  return { sqlite, env: serverEnvFromBunConfig({ sqlite, blobDir: path.join(scratch(), 'blobs'), ...OWNER_ENV, SECRET_WRAP_KEY: WRAP }) };
}

function rigFor(target: DeploymentTarget): Rig {
  const prunes: unknown[] = [];
  const recovery = {
    admission: { ready: true }, status: async () => ({ attempt: null, stage: 'idle', form: 'artifact', startedAt: null, recoverable: false, staged: null, export: null }),
    pendingStagingPrunes: async () => 0,
    pruneStagings: async (request: unknown) => { prunes.push(request); return { releasedFiles: 0, releasedStagings: 0, pending: 0, refused: null }; },
  };
  const { sqlite, env: base } = target === 'cloudflare' ? hosted() : selfHosted();
  const env = { ...base, origin: ORIGIN, recovery, harnessLaunch: async () => {} } as unknown as ServerEnv;
  const server = createServer({ now: () => Date.now(), sourceOf: () => '1.2.3.4', fetchImpl: fetch });
  env.completionProvider = async () => null;
  const rig: Rig = { target, env, sqlite, prunes, fetch: (request) => server.handleRequest(request, env) };
  seedWorld(rig);
  return rig;
}

/** What every behavior case drives against: an active project with work to do, an embedding backlog and a release-tracked repository. */
function seedWorld(r: Rig): void {
  const q = (sql: string, ...args: unknown[]) => r.sqlite.query(sql).run(...(args as never[]));
  q(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'agent', 'built-in', 1, ?)`, NOW);
  q(`INSERT INTO spores (project_id, id, agent_id, content, observation_type, created_at) VALUES ('proj_1', 'spore_1', 'myco-agent', 'project architecture', 'decision', ?)`, NOW);
  for (const capability of ['vault_evolution', 'cortex', 'canopy']) {
    q(`INSERT OR REPLACE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', ?, 1, 0, 'test')`, capability);
  }
  const at = NOW - 3_600_000;
  q(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, ended_at) VALUES ('proj_1', 's_clock', 'machine_1', 'tok_1', ?, ?, 'claude-code', ?)`, at, at, at);
  insertFixtureEvents(r.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'s_clock' AS session_id,'p_clock' AS prompt_id,'e_clock' AS event_id,'scheduled extraction input' AS text,'user' AS origin,'h_clock' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at,0 AS processed)`, [at, at, at]);
  seedMemberRoleAccount(r.sqlite);
}

const json = async (response: Response): Promise<Record<string, unknown>> => response.json() as Promise<Record<string, unknown>>;
const put = async (r: Rig, leaf: string, value: unknown) => r.fetch(await asOwnerPut(r.env.db, `/api/settings/${leaf}`, { value }));
const reset = async (r: Rig, leaf: string) => r.fetch(new Request(`https://s/api/settings/${leaf}`, { method: 'DELETE', headers: Object.fromEntries((await asOwnerPost(r.env.db, `/api/settings/${leaf}`)).headers) }));
async function row(r: Rig, leaf: string): Promise<Record<string, unknown>> {
  const answer = await json(await r.fetch(await asOwner(r.env.db, '/api/settings')));
  return (answer.leaves as Array<Record<string, unknown>>).find((entry) => entry.leaf === leaf)!;
}
const storedRaw = (r: Rig, leaf: string, text: string) => r.sqlite.query(`INSERT OR REPLACE INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, 1, 'historic')`).run(leaf, text);

/** A consumer: a production function, and the module under `packages/myco-server/src` (or `packages/myco/src`) that exports it. */
interface Consumer { module: string; fn: (...args: never[]) => unknown; member?: true }

/** One leaf's behavior case. */
interface BehaviorCase {
  consumer?: Consumer;
  /** A value its rule admits on the target, distinct from the default the consumer applies. */
  value: (target: DeploymentTarget) => unknown;
  /** A value its rule refuses. */
  invalid: (target: DeploymentTarget) => unknown;
  /** Leaves written first, through the same route. */
  setup?: (target: DeploymentTarget) => Array<[string, unknown]>;
  /** Targets that do not offer the leaf: a write is refused there. */
  notOn?: readonly DeploymentTarget[];
  /** A stored value the rule refuses holds the consumer's work, which says why, rather than falling back to the default. */
  invalidHolds?: true;
  /** The document has no effective overrides, though the clock still uses its declared task schedules. */
  invalidDocument?: true;
  /**
   * What a stored value the rule refuses means, where it is not the default: the same as this valid value, or this
   * observation. Retention and backups keep everything, clamp or hold rather than delete or stop more.
   */
  invalidMeans?: { value: unknown } | { observed: unknown };
  /** What the consumer does now, read without changing anything a later read depends on. */
  observe(r: Rig): Promise<unknown>;
}

const offer = (id: string): OfferedHarness => ({ id, authenticated: true, profile: { model: 'flag', efforts: [...PROFILE_HARNESSES[id]!.allowedEfforts] } });
const selection = async (r: Rig, task: string, offers: OfferedHarness[]) => {
  const { selected, reason } = await selectWorkerExecution(r.env, task, offers, await settingTexts(r.env.db, CLAIM_SETTING_LEAVES), undefined, WORKER_CAPABILITIES);
  return selected === null ? { reason } : { harness: selected.harness, model: selected.profile.model, effort: selected.profile.effort, env: Object.keys(selected.credentialEnv) };
};
const at = (module: string, fn: (...args: never[]) => unknown): Consumer => ({ module, fn });

/** The extraction schedule a Project twenty days quiet meets, decided against the leaves as the clock reads them. */
const quietDecision = async (r: Rig) => decideTask(r.env, 'proj_1', NOW - 20 * DAY, 'extract-curate', scheduleFor('extract-curate', { intervalSeconds: 3600, runIn: ['idle', 'sleep'], overlap: 'skip', maxRunsPerDay: 12 }, {}), 'idle', await scheduleLeaves(r.env), NOW);
const extractionDecision = async (r: Rig, lastEntryAt: number | null) => {
  const leaves = await scheduleLeaves(r.env);
  const facts = {
    runs: new Map([[taskFactsKey('proj_1', 'title-summary'), { live: false, lastEntryAt, entriesSince: lastEntryAt === null ? 0 : 1 }]]),
    capabilities: new Set([taskFactsKey('proj_1', 'vault_evolution')]),
  };
  return decideTask(r.env, 'proj_1', NOW - 3_600_000, 'title-summary',
    scheduleFor('title-summary', { intervalSeconds: 3600, runIn: ['idle', 'sleep'], overlap: 'skip', maxRunsPerDay: 12 }, leaves.overrides), 'idle', leaves, NOW, facts);
};
/** Runs the clock dispatched at this wake; each is removed again so the next read starts from the same state. */
async function dispatched(r: Rig): Promise<number> {
  const report = await runScheduledTasks(r.env, 'idle', NOW, ORIGIN);
  r.sqlite.run(`DELETE FROM agent_runs`);
  return report.dispatched;
}
/** Whether the titling convergence takes an open session that has been quiet for an hour; the session and every run are removed again. */
async function titlesQuietSession(r: Rig): Promise<number> {
  const quietSince = NOW - 3_600_000;
  r.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent) VALUES ('proj_1', 's_quiet', 'machine_1', 'tok_1', ?, ?, 'claude-code')`, [quietSince, quietSince]);
  insertFixtureEvents(r.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,'s_quiet' AS session_id,'p_quiet' AS prompt_id,'e_quiet' AS event_id,'a session gone quiet' AS text,'user' AS origin,'h_quiet' AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at,1 AS processed)`, [quietSince, quietSince, quietSince]);
  await publishFixture({ sqlite: r.sqlite, serverEnv: r.env });
  try {
    await backfillTitles(r.env, NOW, 'idle');
    return (r.sqlite.query(`SELECT COUNT(*) AS n FROM agent_runs WHERE json_extract(run_context, '$.session_id') = 's_quiet'`).get() as { n: number }).n;
  } finally {
    r.sqlite.run(`DELETE FROM agent_runs`);
    r.sqlite.run(`DELETE FROM events WHERE session_id = 's_quiet'`);
    r.sqlite.run(`DELETE FROM sessions WHERE session_id = 's_quiet'`);
    r.sqlite.run(`UPDATE sessions SET titled_at = NULL`);
  }
}
const mapSchedule = async (r: Rig) => scheduledTasks((await scheduleLeaves(r.env)).overrides).find((t) => t.task === MAP_TASK)?.schedule ?? null;
const sessionParts = async (r: Rig, kind: 'start' | 'subagent') =>
  (await composeSessionContext(r.env.db, { projectId: 'proj_1' }, await readRecallLeaves(r.env.db), true,
    { kind, sessionId: `s_${crypto.randomUUID()}`, agentId: 'sub', now: NOW }, { preview: true })).context;
const promptSkips = async (r: Rig, text: string) =>
  (await composePromptContext(r.env.db, { projectId: 'proj_1' }, await readRecallLeaves(r.env.db), true,
    ((sessionId) => ({ sessionId, admission: sessionWriteAdmission({ projectId: 'proj_1', machineId: 'machine_1' }, sessionId), promptId: 'p', text, now: NOW }))(`s_${crypto.randomUUID()}`))).skipped.concat();
const retentionRows = Array.from({ length: 20 }, (_, i) => ({ id: `b${i}`, created_at: NOW - i * DAY, pinned: 0 }));

async function memberStatus(r: Rig): Promise<unknown> {
  const { token } = await issueMemberToken(r.env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
  return ((await json(await r.fetch(memberPost(token, {}, '/members/status')))).retention as Record<string, unknown>).transcripts;
}

const taskTier = (tier: ReasoningTier): Array<[string, unknown]> => [['agent.tasks', { 'title-summary': { reasoningLevel: tier } }]];
const MODEL_SAMPLES: Readonly<Record<string, string>> = { 'claude-code': 'claude-contract-test', codex: 'gpt-5-contract', opencode: 'anthropic/claude-contract-test' };
const modelFor = (harness: string, tier: ReasoningTier): Array<[string, unknown]> =>
  PROFILE_HARNESSES[harness]!.models[tier] === null ? [[`agent.reasoning_map.${harness}.${tier}`, MODEL_SAMPLES[harness]!]] : [];
const harnessModule = 'core/harness.ts';
const selectHarness = at(harnessModule, selectWorkerExecution);

function profileCases(): Record<string, BehaviorCase> {
  const out: Record<string, BehaviorCase> = {};
  for (const harness of CONFIGURABLE_PROFILE_HARNESSES) {
    const observe = (r: Rig) => selection(r, 'title-summary', [offer(harness)]);
    for (const tier of REASONING_TIERS) {
      out[`agent.reasoning_map.${harness}.${tier}`] = {
        consumer: selectHarness, invalidHolds: true, observe,
        setup: () => taskTier(tier),
        value: () => MODEL_SAMPLES[harness]!, invalid: () => '!! not a model',
      };
      const efforts = PROFILE_HARNESSES[harness]!.allowedEfforts;
      out[`agent.effort_map.${harness}.${tier}`] = {
        consumer: selectHarness, invalidHolds: true, observe,
        setup: () => [...taskTier(tier), ...modelFor(harness, tier)],
        value: () => efforts.find((e) => e !== PROFILE_HARNESSES[harness]!.efforts[tier])!, invalid: () => 'warp',
      };
    }
  }
  return out;
}

/** Every live Deployment leaf's consumer and behavior case. Each invalid sample changes the result a read that ignored the leaf's rule would act on. */
const CASES: Readonly<Record<string, BehaviorCase>> = {
  'agent.scheduled_tasks_enabled': { consumer: at('core/scheduled-tasks.ts', runScheduledTasks), value: () => true, invalid: () => 1, observe: async (r) => (await scheduleLeaves(r.env)).enabled },
  'agent.scheduled_tasks_active_window_days': {
    consumer: at('core/scheduled-tasks.ts', decideTask), setup: () => [['agent.scheduled_tasks_enabled', true]],
    value: () => 30, invalid: () => 30.5, observe: quietDecision,
  },
  'agent.cold_project_threshold_days': {
    consumer: at('core/scheduled-tasks.ts', decideTask), setup: () => [['agent.scheduled_tasks_enabled', true], ['agent.scheduled_tasks_active_window_days', 30]],
    value: () => 30, invalid: () => 30.5, observe: quietDecision,
  },
  'agent.titling_idle_close_minutes': { consumer: at('core/titling.ts', backfillTitles), value: () => 30, invalid: () => 4, observe: titlesQuietSession },
  'cortex.canopy.refresh.background_period_minutes': {
    consumer: at('core/schedule-rules.ts', scheduledTasks), setup: () => [['agent.scheduled_tasks_enabled', true]],
    value: () => 30, invalid: () => 20_000, invalidMeans: { value: 10_080 }, observe: async (r) => (await mapSchedule(r))?.intervalSeconds ?? null,
  },
  'agent.tasks': {
    consumer: at('core/schedule-rules.ts', scheduledTasks), value: () => ({ 'canopy-map': { schedule: { intervalSeconds: 600 } } }), invalid: () => [], invalidDocument: true,
    observe: async (r) => scheduledTasks((await scheduleLeaves(r.env)).overrides).find((t) => t.task === 'canopy-map')?.schedule.intervalSeconds,
  },
  'agent.budget.daily_usd': {
    consumer:at('db/runs/budget-policy.ts',budgetHeld),value:()=>5,invalid:()=>0.5,
    async observe(r) {
      await completeBudgetMigration(r.env.db,NOW);
      r.sqlite.run("INSERT OR IGNORE INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','Agent','built-in',1,0)");
      r.sqlite.run("INSERT OR IGNORE INTO agent_runs(project_id,id,agent_id,task,status,queued_at,origin) VALUES('proj_1','budget-contract','myco-agent','title-summary','queued',0,'automatic')");
      return budgetHeld(r.env.db,'proj_1','budget-contract',6,NOW);
    },
  },
  ...Object.fromEntries((['concurrent_runs', 'task_concurrent_runs', 'task_runs_per_hour'] as const).map((limit) => [`agent.limits.${limit}`, {
    consumer: at('core/harness.ts', dispatchTask), value: () => 1, invalid: () => 1.5, observe: heldDispatch,
  } satisfies BehaviorCase])),
  'worker.harness': {
    consumer: selectHarness, setup: () => modelFor('codex', 'default'),
    value: () => 'codex', invalid: () => 'nobody', observe: (r) => selection(r, 'title-summary', [offer('claude-code'), offer('codex')]),
  },
  'worker.harness_fallback': {
    consumer: selectHarness, setup: () => [['worker.harness', 'opencode'], ...modelFor('codex', 'default')],
    value: () => ['codex'], invalid: () => ['codex', 'codex'], observe: (r) => selection(r, 'title-summary', [offer('claude-code'), offer('codex')]),
  },
  'instructions.template': {
    consumer: at('core/recall.ts', composeSessionContext), value: () => 'Use the house style.', invalid: () => 'a\u0001b', observe: (r) => sessionParts(r, 'start'),
  },
  'cortex.instructions.inject_on_session_start': {
    consumer: at('core/recall.ts', composeSessionContext), setup: () => [['instructions.template', 'Use the house style.']],
    value: () => false, invalid: () => 0, observe: (r) => sessionParts(r, 'start'),
  },
  'cortex.instructions.inject_on_subagent_start': {
    consumer: at('core/recall.ts', composeSessionContext), setup: () => [['instructions.template', 'Use the house style.']],
    value: () => false, invalid: () => 0, observe: (r) => sessionParts(r, 'subagent'),
  },
  'cortex.spores.inject_on_prompt_submit': {
    consumer: at('core/recall.ts', composePromptContext), value: () => false, invalid: () => 0, observe: (r) => promptSkips(r, 'how is the project laid out'),
  },
  'cortex.spores.max_per_prompt': {
    consumer: at('core/recall.ts', composePromptContext), value: () => 0, invalid: () => -1, observe: (r) => promptSkips(r, 'how is the project laid out'),
  },
  'cortex.plans.inject_intent_nudge_on_prompt_submit': {
    consumer: at('core/recall.ts', composePromptContext), value: () => false, invalid: () => 0, observe: (r) => promptSkips(r, 'write the implementation plan'),
  },
  'cortex.canopy.exclude.patterns': {
    consumer: at('core/canopy.ts', mapInputHash), value: () => ['dist/**'], invalid: () => [''],
    observe: async (r) => mapInputHash(await readMapSettings(r.env.db), { url: 'https://example.com/o/r.git', branch: 'main', commit: 'a'.repeat(40) }),
  },
  'release_provenance.reconcile_interval_minutes': {
    consumer: at('core/release-provenance.ts', reconcileReleaseProvenance), value: () => 30, invalid: () => 30.5,
    async observe(r) {
      const store = releaseProvenance(r.env.db);
      if ((await store.describe('proj_1')).revision === null) {
        await store.save('proj_1', { revision: null, enabled: true, productionRefs: ['refs/tags/v*'], integrationRefs: ['origin/main'], packageMap: [], includeUnknown: true, maxLookups: 1 }, 'test', NOW);
      }
      r.sqlite.run(`UPDATE project_release_provenance SET check_started_at = ?, check_run_id = NULL, check_lease_until = NULL, check_requested_at = NULL WHERE project_id = 'proj_1'`, [NOW - 20 * 60_000]);
      r.sqlite.run(`UPDATE release_check_due SET next_at = ?, lease_id = NULL, lease_until = NULL WHERE project_id = 'proj_1'`, [NOW - 20 * 60_000]);
      await reconcileReleaseProvenance({ ...r.env, outbound: async () => new Response('{}', { status: 404 }) }, NOW);
      return (r.sqlite.query(`SELECT check_started_at FROM project_release_provenance WHERE project_id = 'proj_1'`).get() as { check_started_at: number }).check_started_at === NOW;
    },
  },
  'agent.run_retention_days': {
    consumer: at('core/jobs-run.ts', agentRunRetention), value: () => 200, invalid: () => 400, invalidMeans: { value: 365 },
    async observe(r) {
      r.sqlite.run(`INSERT OR REPLACE INTO agent_runs (project_id, id, agent_id, task, status, started_at, completed_at, resumable) VALUES ('proj_1', 'run_old', 'myco-agent', 'title-summary', 'completed', ?, ?, 0)`, [NOW - 101 * DAY, NOW - 100 * DAY]);
      const pruned = await agentRunRetention(r.env, NOW);
      r.sqlite.run(`DELETE FROM agent_runs`);
      return pruned;
    },
  },
  'retention.transcripts': {
    consumer: at('core/deployment-status.ts', readCredentialStatus), value: () => 0, invalid: () => -1, invalidHolds: true, observe: memberStatus,
  },
  'retention.raw_days': {
    consumer: at('core/deployment-status.ts', readCredentialStatus), value: () => 5, invalid: () => 0, invalidHolds: true, observe: memberStatus,
  },
  'backup.auto_interval_hours': {
    consumer: at('core/recovery-schedule.ts', recoveryScheduleOf), value: () => 6, invalid: () => 'soon', invalidMeans: { value: 720 },
    observe: async (r) => { const s = await recoveryScheduleOf(r.env, NOW); return { due: s.due, idle: s.idleCode, hours: s.intervalHours }; },
  },
  'backup.recovery.keep_stagings': {
    consumer: at('core/jobs-run.ts', JOB_IMPLEMENTATIONS[STAGING_RETENTION_JOB]!), value: () => 5, invalid: () => 0.5, invalidMeans: { observed: [] },
    observe: stagingPrunes,
  },
  'backup.retention.keep_daily': {
    consumer: at('core/backup-retention.ts', retentionDecision), value: () => 3, invalid: () => 3.5, invalidMeans: { observed: 0 }, observe: backupVictims,
  },
  'backup.retention.keep_weekly': {
    consumer: at('core/backup-retention.ts', retentionDecision), setup: () => [['backup.retention.keep_daily', 1]], value: () => 0, invalid: () => 2.5,
    invalidMeans: { observed: 0 }, observe: backupVictims,
  },
  ...Object.fromEntries((['optimize', 'integrity'] as const).flatMap((check) => {
    const [toggle, interval] = check === 'optimize'
      ? ['maintenance.auto_optimize', 'maintenance.auto_optimize_interval_hours'] : ['maintenance.auto_integrity_check', 'maintenance.auto_integrity_check_interval_hours'];
    const observe = (r: Rig) => maintenanceDue(r.env, check, NOW);
    return [
      [toggle, { consumer: at('core/store-maintenance.ts', maintenanceDue), setup: () => [[interval, 24]], value: () => true, invalid: () => 1, observe } satisfies BehaviorCase],
      [interval, { consumer: at('core/store-maintenance.ts', maintenanceDue), setup: () => [[toggle, true]], value: () => 24, invalid: () => 24.5, observe } satisfies BehaviorCase],
    ];
  })),
  'storage.plan': {
    consumer: at('core/storage-report.ts', readStorage), notOn: ['bun'], value: () => 'paid', invalid: () => 'enterprise', observe: async (r) => (await readStorage(r.env, NOW)).limit,
  },
  'capture.auto_create_projects': {
    consumer: at('db/storage/projects.ts', projectCreationAllowed), value: () => false, invalid: () => 0, observe: (r) => first(r.env.db, projectCreationAllowed(MEMBER_PRINCIPAL.id)),
  },
  'server.update.automatic': { value: () => true, invalid: () => 0, observe: async r => (await serverUpdatePolicy(r.env.db)).automatic },
  'server.update.channel': { value: () => 'beta', invalid: () => 'other', observe: async r => (await serverUpdatePolicy(r.env.db)).channel },
  'import.spores_enabled': { value: () => true, invalid: () => 0, observe: r => sporeImportEnabled(r.env.db) },
  'import.enabled': { consumer: at('core/import-policy.ts', importPolicy), value: () => false, invalid: () => 0, observe: importPlan },
  'import.window_days': { consumer: at('core/import-policy.ts', importPolicy), value: () => 7, invalid: () => 2.5, observe: importPlan },
  'import.max_sessions_per_harness': { consumer: at('core/import-policy.ts', importPolicy), value: () => 1, invalid: () => 1.5, observe: importPlan },
  'single_turn.provider': {
    // A stored provider Myco does not offer is a held choice: nothing answers, and no other answerer takes its work.
    value: () => 'anthropic', invalid: () => 'not-bundled', invalidMeans: { observed: 'held: not_offered' }, observe: (r) => completionObservation(r, 'url'),
  },
  'single_turn.model': {
    setup: () => [['single_turn.base_url', 'https://models.internal/v1']],
    value: () => 'local-title-model', invalid: () => '', observe: (r) => completionObservation(r, 'model'),
  },
  'single_turn.base_url': {
    setup: () => [['single_turn.model', 'local-title-model']],
    value: () => 'https://models.internal/v1', invalid: () => 'not a url', observe: (r) => completionObservation(r, 'url'),
  },
  'embedding.provider': {
    consumer: at('core/embedding/configured-provider.ts', configuredEmbeddingProvider),
    value: (target) => target === 'cloudflare' ? 'openrouter' : 'ollama', invalid: (target) => target === 'cloudflare' ? 'ollama' : 'nope',
    observe: providerKey,
  },
  'embedding.model': {
    consumer: at('core/embedding/configured-provider.ts', configuredEmbeddingProvider),
    setup: (target) => target === 'bun' ? [['embedding.provider', 'ollama']] : [],
    value: (target) => target === 'cloudflare' ? '@cf/baai/bge-large-en-v1.5' : 'mxbai-embed-large', invalid: () => '', observe: providerKey,
  },
  'embedding.base_url': {
    consumer: at('core/embedding/configured-provider.ts', configuredEmbeddingProvider), notOn: ['cloudflare'],
    setup: (target) => target === 'bun' ? [['embedding.provider', 'ollama']] : [],
    value: () => 'http://models.internal:11434', invalid: () => 'not a url', observe: providerKey,
  },
  'embedding.prevent_deep_sleep': {
    consumer: at('core/embedding/jobs.ts', embeddingKeepsAwake), setup: (target) => target === 'bun' ? [['embedding.provider', 'ollama']] : [],
    value: () => false, invalid: () => 0, observe: (r) => embeddingKeepsAwake(r.env, NOW),
  },
  ...profileCases(),
};

/** What the dispatcher answers for an extraction while one run of it is live: the limit it is held by, if any. */
async function heldDispatch(r: Rig): Promise<unknown> {
  for (let i = 0; i < 1; i++) {
    r.sqlite.run(`INSERT INTO agent_runs (project_id, id, agent_id, task, status, started_at) VALUES ('proj_1', ?, 'myco-agent', 'title-summary', 'running', ?)`, [`run_live_${i}`, NOW - 10 * 60_000]);
  }
  const outcome = await dispatchTask(r.env, 'title-summary', 'proj_1', { serverUrl: ORIGIN, actor: 'test', timeoutSeconds: 120, params: { session_id: 's_clock', mode: 'claim' } }, NOW);
  r.sqlite.run(`DELETE FROM agent_runs`);
  return 'heldBy' in outcome ? outcome.heldBy ?? null : outcome;
}

/** The import plan the server answers for three transcripts of one agent, ten days old: what it admits, under what policy. */
async function importPlan(r: Rig): Promise<unknown> {
  const { tokenId } = await issueMemberToken(r.env.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
  const candidates = [1, 2, 3].map((n) => ({ sessionId: `s_import_${n}`, transcriptId: `tx_import_${n}`, agent: 'claude-code', sizeBytes: 1000, modifiedAt: NOW - 10 * DAY, headHash: null }));
  const answer = await json(await askAsMachine(handleImportPlan, r.env, { projectId: 'proj_1', memberId: 'mem_machine_1', machineId: 'machine_1', tokenId, now: NOW }, { candidates }));
  return { policy: answer.policy ?? null, counts: answer.counts ?? null, refused: answer.code ?? answer.reason ?? null };
}

/** What the recovery-copy retention job asks the producer to release now, as each request it makes. */
async function stagingPrunes(r: Rig): Promise<unknown> {
  r.prunes.length = 0;
  await JOB_IMPLEMENTATIONS[STAGING_RETENTION_JOB]!(r.env, NOW, 'idle');
  return r.prunes.map((request) => (request as { keep: number }).keep);
}

/** How many of twenty manual exports, one a day, backup retention lets go of. */
async function backupVictims(r: Rig): Promise<number> {
  for (let i = 0; i < 20; i++) {
    r.sqlite.run(`INSERT OR REPLACE INTO backups (id, key, created_at, size_bytes, counts_json, schema_version, producer, pinned) VALUES (?, ?, ?, 1, '{}', 1, 'test', 0)`, [`b${i}`, `k${i}`, NOW - i * DAY]);
  }
  const decision = await retentionDecision(r.env.db, retentionRows.length);
  return decision.ready ? decision.victims.length : 0;
}

async function providerKey(r: Rig): Promise<string | null> {
  const secrets = deploymentSecretStore(r.env.db, r.env.wrappingKey);
  if ((await secrets.describe('openrouter')).configured === false) await secrets.put('openrouter', 'or-contract-key', 'test', NOW);
  return (await r.env.embeddingProvider!())?.modelKey ?? null;
}


async function completionObservation(r: Rig, field: 'model' | 'url'): Promise<unknown> {
  let url: string | null = null;
  const provider = await configuredCompletionProvider(r.env.db, r.env.wrappingKey, async (input, init) => {
    url = String(input);
    return Response.json({ choices: [{ message: { content: JSON.parse(String(init?.body)).model } }] });
  }, { target: r.target, bindingProvider: model => ({ model, complete: async () => ({ text: model, usage: null }) }) });
  if (provider === null) return null;
  if ('held' in provider) return `held: ${provider.held.reason}`;
  const answer = await provider.complete({ messages: [{ role: 'user', content: 'Title this session' }] });
  return field === 'model' ? answer.text : url;
}

export { type Rig, NOW, ORIGIN, scratch, rigFor, json, put, reset, row, storedRaw, offer, selection, extractionDecision, modelFor, CASES, providerKey };
