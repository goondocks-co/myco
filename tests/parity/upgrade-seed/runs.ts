import { event, owner, untilPublished } from '../clients/requests.ts';
import { expect } from 'bun:test';
import { toBase64Url } from '@myco-server-worker/base64.js';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { offeredHarness } from '../../myco-server/helpers/offered-harness.ts';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { ageRows, documentsPublished, lit, type ParityTarget } from '../harness.ts';
import { client, pick, setting, type RouteTarget, type SeedTarget } from './requests.ts';

/** The runs and runner a Deployment's owner started, and an export its server holds. */
export interface RunsSeed {
  queued: string;
  claimed: string;
  running: string;
  runner: { id: string; token: string };
  backup: string;
}

const dispatch = async (target: SeedTarget): Promise<string> => {
  const answer = await owner(target, '/api/harness/dispatch', { method: 'POST', body: JSON.stringify({ task: 'title-summary', projectId: target.projectId, timeoutSeconds: 120 }) });
  expect(answer.status).toBe(200);
  return String(answer.body.runId);
};

/**
 * A runner the owner approved through the device flow, which reports its model catalog and claims the turn cards an
 * ended session is due (an attempt), a run the owner withdrew from the queue, one left queued, and an export an earlier server made.
 */
export async function seedRuns(target: SeedTarget, stamp: number, ended: string): Promise<RunsSeed> {
  // The owner lets workers run scheduled work within a daily budget, on a harness each worker signs in itself.
  for (const [leaf, value] of [['agent.scheduled_tasks_enabled', true], ['agent.budget.daily_usd', 1]] as const) {
    expect((await setting(target, `/api/settings/${leaf}`, { value })).status).toBe(200);
  }
  // An ended session is due for its turn cards, which the runner claims.
  await event(target, ended, 'session.end', { endedAt: stamp - 3_000_000 }, stamp - 3_000_000);
  await documentsPublished(target, ended);
  const token = `mycorun_${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const started = await client(target, '/auth/runner/start', { name: 'upgrade-mini', machineId: `upgrade-runner-${stamp}`, machineName: 'Upgrade mini', os: 'linux', candidate: token });
  expect(started.status).toBe(200);
  const approved = await owner(target, '/api/device/approve-runner', { method: 'POST', body: JSON.stringify({ user_code: started.body.user_code }) });
  expect(approved.status).toBe(200);
  expect((await client(target, '/auth/runner/poll', { device_code: started.body.device_code })).body).toMatchObject({ registered: true });
  const runner = { id: String(approved.body.runnerId), token };
  expect((await client(target, '/runners/contact', { machineId: `upgrade-runner-${stamp}` }, token)).body).toMatchObject({ persisted: true });
  const catalog = await client(target, '/worker/models', { catalog: {
    observedOrder: 1, harness: 'opencode', source: { kind: 'command', command: 'opencode models' }, signIn: 'worker-login', fetchedAt: stamp,
    models: [{ id: 'anthropic/claude-sonnet-5-5', label: 'Claude Sonnet 5.5' }],
  } }, token);
  expect(catalog.status).toBe(200);
  const claim = await client(target, '/worker/claim', { harnesses: [offeredHarness('claude-code')], capabilities: WORKER_CAPABILITIES }, token);
  expect(claim.body).toMatchObject({ claimed: true });
  const claimed = String(claim.body.run.id);
  // An expired automatic attempt publishes a subject interruption through the wake.
  await ageRows(target, { table: 'agent_runs', column: 'lease_expires_at', byMs: 3_600_000, match: { project_id: target.projectId, id: claimed } });
  await untilPublished(target, () => owner(target, `/api/projects/${target.projectId}/runs/${claimed}`),
    answer => answer.body.run?.status === 'skipped');

  const runningSession = `${ended}-running`;
  const earlier = stamp - 3_600_000;
  const promptId = crypto.randomUUID();
  await event(target, runningSession, 'session.start', { agent: 'codex', startedAt: earlier }, earlier);
  await event(target, runningSession, 'prompt', { promptId, text: 'Verify an active attempt survives schema upgrade.', origin: 'user' }, earlier + 1);
  await event(target, runningSession, 'response', { responseId: crypto.randomUUID(), promptId, text: 'Preserve the running attempt.' }, earlier + 2);
  await event(target, runningSession, 'session.end', { endedAt: earlier + 3 }, earlier + 3);
  await documentsPublished(target, runningSession);
  const active = await client(target, '/worker/claim', { harnesses: [offeredHarness('claude-code')], capabilities: WORKER_CAPABILITIES }, token);
  expect(active.body).toMatchObject({ claimed: true });
  const running = String(active.body.run.id);

  expect((await owner(target, '/api/secrets/anthropic', { method: 'PUT', body: JSON.stringify({ value: `sk-ant-api-upgrade-seed-${stamp}` }) })).status).toBe(200);
  // A run the owner withdraws leaves the queue, which counts the hour it waited.
  expect((await owner(target, `/api/projects/${target.projectId}/runs/${await dispatch(target)}/cancel`, { method: 'POST' })).status).toBe(200);
  const queued = await dispatch(target);
  // A pinned export of an earlier server: its object, and the row naming its key, size and digest.
  const backup = `bk_${crypto.randomUUID()}`, key = `backups/${backup}.jsonl`;
  const body = `${JSON.stringify({ format: 'myco-backup/1', deploymentId: target.deploymentId, schemaVersion: 854, createdAt: stamp, producer: 'upgrade-seed', counts: {} })}\n`;
  await target.storeObject(key, body);
  await target.sql(`INSERT INTO backups(id,key,created_at,size_bytes,counts_json,schema_version,producer,pinned,sha256)
    VALUES (${lit(backup)},${lit(key)},${stamp},${body.length},'{}',854,'upgrade-seed',1,${lit(await sha256Hex(body))})`);
  return { queued, claimed, running, runner, backup };
}

/** A stored export as the server holds it: its row and its object's text. */
export async function observeExport(target: Pick<ParityTarget, 'sql' | 'objectText'>, id: string): Promise<unknown> {
  const [row] = await target.sql(`SELECT key,created_at,size_bytes,schema_version,pinned,sha256 FROM backups WHERE id=${lit(id)}`);
  return { row, text: row === undefined ? null : await target.objectText!(String(row.key)) };
}

/** What the owner reads of the seeded runs, runner and catalog. */
export async function observeRuns(target: RouteTarget, seed: RunsSeed): Promise<Record<string, unknown>> {
  const project = `/api/projects/${target.projectId}`;
  const run = async (id: string) => {
    const answer = await owner(target, `${project}/runs/${id}`);
    return [answer.status, pick(answer.body.run, ['id', 'task', 'status', 'startedBy']), answer.body.attemptCount];
  };
  const runners = await owner(target, '/api/runners');
  return {
    queued: await run(seed.queued),
    claimed: await run(seed.claimed),
    running: await run(seed.running),
    runner: [runners.status, (runners.body.runners ?? []).filter((row: { id: string }) => row.id === seed.runner.id).map((row: { models?: unknown[] }) => ({
      ...pick(row, ['id', 'name', 'machineId', 'state', 'offers']),
      // The model catalog the runner reported.
      models: (row.models ?? []).map((catalog) => pick(catalog, ['harness', 'source', 'available', 'fetchedAt'])),
    }))],
  };
}
