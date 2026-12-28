import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { issueMemberToken } from './helpers/member-token.js';
import { offeredHarness } from './helpers/offered-harness.js';
/**
 * The repository map as a worker run outcome, from the dispatch to the row it
 * owed and the read an agent makes of it.
 *
 * A map run is dispatched, claimed by a worker with the checkout capability,
 * pinned to a commit through the worker's repository step — which pins the
 * run's map input with it — and writes its map over the run's own credential.
 * The Deployment then judges the close: a map this run wrote against the input
 * it pinned, or a pass over an input the current map already reflects.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { MAP_ACTION, MAP_TASK, MAP_LIMITS, type MapArtifact } from '@goondocks/myco-shared/canopy';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import worker from '@myco-server-worker/entry/cloudflare.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { claimNextRun, dispatchTask, endLeasedRun } from '@myco-server-worker/core/harness.js';
import { connectRepository, githubFixture, SOURCE_URL, withApp } from './helpers/github-app.js';
import { prepareWorkerRepository } from '@myco-server-worker/core/worker-repository.js';
import { NO_MAP_MESSAGE } from '@myco-server-worker/mcp/tools/cortex.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import { memberHeaders, sqliteEnv } from './helpers/fixtures.js';
import { RUN_AUDIT } from '../helpers/run-audit.ts';

const ORIGIN = 'https://s';
const SOURCE = { url: SOURCE_URL, branch: 'main' };
const OFFERED = [offeredHarness('claude-code')];
const COMMIT_A = 'a'.repeat(40);
const cleanups: Array<() => void> = [];
afterEach(() => { for (const close of cleanups.splice(0)) close(); });

const grounding = (path: string) => ({ path, sha256: 'c'.repeat(64) });
const ARTIFACT: MapArtifact = {
  directories: [{ path: 'src', annotation: 'The application source.', groundedIn: [grounding('src/main.ts')] }],
  domains: [{ id: 'startup', title: 'Startup', files: [{ path: 'src/main.ts', annotation: 'Starts the application.', groundedIn: [grounding('src/main.ts')] }] }],
};

async function rig() {
  const e = sqliteEnv({ workerLogin: true });
  cleanups.push(() => e.sqlite.close());
  e.env.SECRET_WRAP_KEY = { get: async () => btoa('r'.repeat(32)) };
  let now = 4_000_000_000_000;
  const clock = () => now;
  await ensureMember(e.db, 'mem_worker', now, 'admin', 'worker');
  const attemptByRun = new Map<string, string>();
  const workerCredential = await runnerCredential(e.db, 'm1', now);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id,name,source,enabled,created_at) VALUES ('myco-agent','myco-agent','built-in',1,?)`, [now]);
  e.sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'proj_1', ?)`, [now]);
  e.sqlite.run(`INSERT OR IGNORE INTO project_capabilities (project_id, capability, enabled, updated_at, updated_by) VALUES ('proj_1', 'canopy', 1, ?, 'test')`, [now]);
  const github = githubFixture();
  const app = () => withApp(e.serverEnv, github);

  /** One tool call over a credential, as a harness child or a member makes it. */
  const call = async (token: string, name: string, input: Record<string, unknown>) => {
    const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: memberHeaders(token, { [PROJECT_HEADER]: 'proj_1' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: input } }),
    }), e.env);
    const body = await res.json() as { result?: { content?: Array<{ text?: string }> }; error?: { message?: string } };
    if (body.error !== undefined) return { failed: body.error.message } as Record<string, unknown>;
    return JSON.parse(body.result?.content?.[0]?.text ?? '{}') as Record<string, unknown>;
  };
  /** Dispatch a map run and have the worker claim it. */
  const claimMap = async () => {
    now += 10;
    expect(await dispatchTask(app(), MAP_TASK, 'proj_1', { serverUrl: ORIGIN, actor: 'mem_worker' }, now))
      .toMatchObject({ dispatched: true, queued: true });
    const claimed = await claimNextRun(app(), { principal: runnerWorker(workerCredential.tokenId, 'm1'), harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now: now + 1 });
    if (!claimed.claimed) throw new Error(`the map run was not claimed: ${claimed.reason}`);
    attemptByRun.set(claimed.run.id, claimed.run.attemptId);
    return claimed.run;
  };
  /** The worker's repository step, pinning the checkout to a commit. */
  const pinCommit = (runId: string, commit: string) =>
    prepareWorkerRepository(app(), { worker: runnerWorker(workerCredential.tokenId, 'm1'), clock }, { projectId: 'proj_1', runId, attemptId: attemptByRun.get(runId), body: { ...SOURCE, commit } });
  const end = (runId: string) => endLeasedRun(app(), { principal: runnerWorker(workerCredential.tokenId, 'm1'), now: clock() }, { projectId: 'proj_1', runId, attemptId: attemptByRun.get(runId), status: 'completed' });
  const connect = () => connectRepository(app(), 'proj_1', { actor: 'mem_worker', now });
  return { e, app, connect, workerCredential, call, claimMap, pinCommit, end, advance: (ms: number) => { now += ms; }, clock };
}

describe('a map run a worker claimed', () => {

  it('persists exact refusal indices in its report while masking actual array output', async () => {
    const r = await rig();
    await r.connect();
    const run = await r.claimMap();
    await r.pinCommit(run.id, COMMIT_A);
    const artifact = {
      ...ARTIFACT,
      domains: Array.from({ length: MAP_LIMITS.domains }, (_, index) => ({
        ...ARTIFACT.domains[0]!, id: `domain-${index}`,
        files: Array.from({ length: MAP_LIMITS.files }, () => ({
          ...ARTIFACT.domains[0]!.files[0]!,
          groundedIn: Array.from({ length: MAP_LIMITS.groundedIn }, () => grounding('src/main.ts')),
        })),
      })),
    };
    const domain = MAP_LIMITS.domains - 1;
    const file = MAP_LIMITS.files - 1;
    const groundingIndex = MAP_LIMITS.groundedIn - 1;
    artifact.domains[domain]!.files[file]!.groundedIn[groundingIndex]!.sha256 = 'invalid-digest-content';
    const refusal = await r.call(run.runToken, 'myco_run_map', { op: 'write', artifact });
    const diagnostic = `artifact.domains.${domain}.files.${file}.groundedIn.${groundingIndex}.sha256: expected exactly ${MAP_LIMITS.sha256} lowercase hex characters (0-9, a-f) for a SHA-256 digest; received string length 22.`;
    expect(refusal.ok).toBe(false);
    expect(await r.call(run.runToken, 'myco_run_map', { op: 'write', artifact: ARTIFACT })).toMatchObject({ written: true });
    const reported = await r.call(run.runToken, 'myco_run', {
      op: 'report', action: MAP_ACTION, summary: 'mapped',
      audit: { ...RUN_AUDIT, failures: [
        { what: refusal.error, recovery: 'Corrected the digest.' },
        { what: 'Tool output: [7] and ["private-array-content"]', recovery: 'Ignored the output.' },
      ] },
    });
    expect(reported).toMatchObject({ recorded: true });
    const stored = r.e.sqlite.query('SELECT audit FROM agent_reports WHERE run_id = ?').get(run.id) as { audit: string };
    expect(JSON.parse(stored.audit).failures).toEqual([
      { what: expect.stringContaining(diagnostic), recovery: 'Corrected the digest.' },
      { what: 'Tool output: … and …', recovery: 'Ignored the output.' },
    ]);
    expect(stored.audit).not.toContain('invalid-digest-content');
    expect(stored.audit).not.toContain('private-array-content');
  });

  it('writes its map, closes completed on it, and is read back over myco_cortex', async () => {
    const r = await rig();
    await r.connect();
    const member = await issueMemberToken(r.e.db, { memberId: 'mem_worker', machineId: 'm1' }, r.clock());
    expect(await r.call(member.token, 'myco_cortex', { op: 'canopy_map' })).toEqual({ content: '', project_id: 'proj_1', is_empty: true, message: NO_MAP_MESSAGE });

    const run = await r.claimMap();
    await r.pinCommit(run.id, COMMIT_A);
    expect(await r.call(run.runToken, 'myco_run_map', { op: 'get' })).toMatchObject({ commit: COMMIT_A, unchanged: false, map: null });
    expect(await r.call(run.runToken, 'myco_run_map', { op: 'write', artifact: { directories: [], domains: [] } }))
      .toEqual({ ok: false, error: expect.stringContaining(`artifact.directories: expected an array of 1..${MAP_LIMITS.directories} entries; received array length 0.`) });
    expect(await r.call(run.runToken, 'myco_run_map', { op: 'write', artifact: JSON.stringify(ARTIFACT) })).toMatchObject({ written: true, commit: COMMIT_A });
    expect(await r.call(run.runToken, 'myco_run_map', { op: 'write', artifact: { ...ARTIFACT, domains: [{ ...ARTIFACT.domains[0]!, title: 'Other' }] } }))
      .toEqual({ ok: false, error: expect.stringContaining('Next call: myco_run') });
    await r.call(run.runToken, 'myco_run', { op: 'report', audit: RUN_AUDIT, action: MAP_ACTION, summary: 'mapped' });
    expect(await r.end(run.id)).toEqual({ ended: true, status: 'completed' });
    expect(r.e.sqlite.query(`SELECT source_run_id AS runId, repository_commit AS commitId FROM canopy_maps WHERE project_id = 'proj_1'`).get())
      .toEqual({ runId: run.id, commitId: COMMIT_A });

    const read = await r.call(member.token, 'myco_cortex', { op: 'canopy_map' });
    expect(read).toMatchObject({ project_id: 'proj_1', repository: { ...SOURCE, commit: COMMIT_A } });
    expect(read.content).toContain('## Directory skeleton');
    expect(read.content).toContain('Starts the application');
    expect(await r.call(member.token, 'myco_cortex', { op: 'canopy_entry' })).toEqual({ ok: false, code: 'not_served', error: "myco_cortex op 'canopy_entry' is not offered by a Deployment" });
  });
});
