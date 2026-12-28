import { runningEnv as sqliteEnv } from './helpers/running-env.js';
import { UNSIGNED_APP } from './helpers/github-app.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { offeredHarness } from './helpers/offered-harness.js';
import {
  WORKER_CAPABILITIES,
} from '@goondocks/myco-shared/repository';
/**
 * What a run is told, and what happens to one nobody can instruct.
 *
 * A worker hands its harness the instruction the claim answers, verbatim, and
 * writes the standing rules the claim hands beside it as the run's
 * instructions file. A harness given an empty prompt ends its turn at once,
 * having called nothing, and the worker then reports a run that did nothing as
 * one that finished. So: the Deployment writes the instruction for every task a
 * worker serves, in the vocabulary of the tools the run's MCP surface actually
 * serves; a task it builds none for is refused at dispatch; and a queued run
 * whose build answers nothing and whose dispatch carried no instruction is
 * ended at the claim, named, and never handed out.
 */
import { describe, expect, it } from 'bun:test';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import {
  claimNextRun,
} from '@myco-server-worker/core/harness.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { buildTaskInput, INPUT_BUILDERS, uninstructedError } from '@myco-server-worker/core/task-inputs.js';
import { taskTools, TITLING_TASK } from '@myco-server-worker/core/task-catalogue.js';
import { acceptedActions } from '@myco-server-worker/core/run-postconditions.js';
import { runAllowlist, runDefinitions } from '@myco-server-worker/mcp/run-surface.js';
import { insertSpore } from '@myco-server-worker/db/spores/records.js';
import { offerCurationCluster } from '@myco-server-worker/db/spores/curation-discovery.js';
import { insertFixtureEvents, turnOnGatedCapabilities } from './helpers/fixtures.js';

const NOW = 1_800_000_000_000;
const ORIGIN = 'https://s';
const CURATION_GROUP = 'curation-input';
const OFFERED = [offeredHarness('claude-code')];

async function rig(options: { curation?: boolean } = {}) {
  const e = sqliteEnv({ workerLogin: true });
  Object.assign(e.env, UNSIGNED_APP);
  turnOnGatedCapabilities(e.sqlite);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  e.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, 'harness runtime', ?, 'member')`, [HARNESS_MEMBER_ID, NOW]);
  e.sqlite.run(`INSERT OR IGNORE INTO projects (project_id, name, created_at) VALUES ('proj_1', 'proj_1', ?)`, [NOW]);
  e.sqlite.run(`INSERT OR REPLACE INTO project_repositories (project_id,revision,url,branch,github_repository_id,github_installation_id,updated_at,updated_by) VALUES ('proj_1','rev_1','https://github.com/goondocks-co/myco','main',1296269,41,?,'mem_x')`, [NOW]);
  // A live plan nobody has touched for a month, which plan curation reads.
  e.sqlite.run(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, title, content, content_hash, status, created_at, updated_at, token_id, received_at)
    VALUES ('proj_1', 'stale-plan', 's-plan', 'e-plan', 'm1', 'Stale plan', '- [ ] pending', 'h', 'active', ?1, ?1, 'tok_1', ?1)`, [NOW - 30 * 86_400_000]);
  await ensureMember(e.db, 'mem_worker', NOW, 'admin', 'a worker');
  const workerToken = (await runnerCredential(e.db, 'm1', NOW)).tokenId;
  const queued = (id: string, task: string, instruction: string | null, context: Record<string, unknown> = {}) => {
    e.sqlite.run(
      `INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec, run_context, instruction)
       VALUES ('proj_1', ?, 'myco-agent', ?, 'queued', ?, 'worker', ?, ?, ?)`,
      [id, task, NOW, JSON.stringify({ serverUrl: ORIGIN, actor: 'deployment', timeoutSeconds: 300 }), JSON.stringify({ timeoutSeconds: 300, ...context }), instruction],
    );
  };
  const row = (id: string) => e.sqlite.query(`SELECT status, error, instruction FROM agent_runs WHERE id = ?`).get(id) as { status: string; error: string | null; instruction: string | null };
  const credentials = () => (e.sqlite.query(`SELECT COUNT(*) AS n FROM member_credentials`).get() as { n: number }).n;
  const claim = (now: number) => claimNextRun(e.serverEnv, { principal: runnerWorker(workerToken, 'm1'), harnesses: OFFERED, capabilities: WORKER_CAPABILITIES, now });
  const endedSession = (sessionId: string) => {
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, branch, started_at, ended_at) VALUES ('proj_1', ?, 'm1', 'tok_1', ?, ?, 'claude-code', 'main', ?, ?)`, [sessionId, NOW - 10_000, NOW, NOW - 10_000, NOW]);
    insertFixtureEvents(e.sqlite, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at) SELECT project_id,event_id,session_id,token_id,'prompt','cli',json_object('promptId',prompt_id,'text',text,'origin',origin,'updatedAt',updated_at),content_hash,created_at,received_at FROM (SELECT 'proj_1' AS project_id,? AS session_id,? AS prompt_id,? AS event_id,'add a retry to the runner' AS text,'user' AS origin,? AS content_hash,? AS created_at,? AS updated_at,'tok_1' AS token_id,? AS received_at)`, [sessionId, `p_${sessionId}`, `e_${sessionId}`, `h_${sessionId}`, NOW - 5000, NOW - 5000, NOW - 5000]);
  };
  // Session s1 has one carded turn learning has not covered.
  e.sqlite.run(`INSERT OR IGNORE INTO learning_sessions (project_id, session_id) VALUES ('proj_1', 's1')`);
  e.sqlite.run(`INSERT INTO turn_cards (project_id, session_id, turn_key, state, records, input_hash, card, signal, created_at, carded_at)
    VALUES ('proj_1', 's1', 'p_s1', 'carded', '[["prompt","p_s1"]]', 'h_s1', 'asked: add a retry', 'low', ?, ?)`, [NOW, NOW]);
  if (options.curation) {
    const members = ['decision-seed', 'decision-peer'].map(id => ({ id, revision: 0, closeness: 1 }));
    for (const { id } of members) await insertSpore(e.db, { projectId: 'proj_1' }, {
      id, agentId: 'myco-agent', sessionId: null, observationType: 'decision', content: 'When delivery stalls, retain queued capture.',
      agentLine: 'When delivery stalls, retain queued capture.', createdAt: NOW, context: null, filePath: null, tags: null, contentHash: null, properties: null, author: null,
    });
    await offerCurationCluster(e.db, 'proj_1', CURATION_GROUP, members, NOW);
  }
  return { e, queued, row, credentials, claim, endedSession };
}

/** Every tool name a text cites in backticks, in either vocabulary a prompt has ever been written in. */
const citedTools = (text: string): string[] => [...text.matchAll(/`((?:myco|vault)_[a-z_]+)`/g)].map((m) => m[1]!);
/** Every `(tool, op)` a text cites as a call. */
const citedOps = (text: string): Array<{ tool: string; op: string }> => [...text.matchAll(/`(myco_[a-z_]+)` op "([a-z_]+)"/g)].map((m) => ({ tool: m[1]!, op: m[2]! }));
/** Every report action a text tells the run to close with. */
const citedActions = (text: string): string[] => [...text.matchAll(/\baction "([a-z_]+)"/g)].map((m) => m[1]!);
/** The ops one run may call, as `tool op`. */
const servedOps = (task: string): Set<string> => {
  const allow = runAllowlist(taskTools(task), { dryRun: false });
  return new Set([...allow.entries()].flatMap(([tool, ops]) => [...ops].map((op) => `${tool} ${op}`)));
};
const PARAMS = { session_id: 's1', mode: 'claim', group: CURATION_GROUP };

describe('every instruction the Deployment builds', () => {
  it('cites only tools the run\'s own MCP surface serves under that name, in the prompt and in the instructions file alike', async () => {
    const r = await rig({ curation: true });
    for (const task of Object.keys(INPUT_BUILDERS)) {
      const built = await buildTaskInput(r.e.serverEnv, task, 'proj_1', NOW, { params: PARAMS });
      expect({ task, built: built !== null && !built.unchanged }).toEqual({ task, built: true });
      if (built === null || built.unchanged) continue;
      const served = new Set(runDefinitions(runAllowlist(taskTools(task), { dryRun: false })).map((d) => d.name));
      for (const [where, text] of [['prompt', built.input.instruction], ['file', built.input.instructions ?? '']] as const) {
        const cited = citedTools(text);
        // A prompt that names no tool at all instructs nothing; a text that names a
        // tool the surface does not serve sends the harness after a call that will fail.
        expect({ task, where, cited: where === 'file' || cited.length > 0, unserved: cited.filter((name) => !served.has(name)) })
          .toEqual({ task, where, cited: true, unserved: [] });
        const ops = servedOps(task);
        expect({ task, where, unservedOps: citedOps(text).filter(({ tool, op }) => !ops.has(`${tool} ${op}`)) }).toEqual({ task, where, unservedOps: [] });
      }
    }
  });

  it('tells reporting runs to close with an accepted action', async () => {
    const r = await rig({ curation: true });
    for (const task of Object.keys(INPUT_BUILDERS)) {
      const built = await buildTaskInput(r.e.serverEnv, task, 'proj_1', NOW, { params: PARAMS });
      if (built === null || built.unchanged) throw new Error(`${task} built nothing`);
      const accepted = acceptedActions(task);
      if (accepted === null || accepted.length === 0) continue;
      const actions = citedActions(built.input.instruction);
      // A run that closes with an action the rule does not accept is recorded as
      // having ended without its report, however faithfully it followed the prompt.
      expect({ task, named: actions.length > 0, unaccepted: actions.filter((a) => !accepted.includes(a)) }).toEqual({ task, named: true, unaccepted: [] });
    }
  });
});

describe('what a claim hands out', () => {
  it('never a run nobody can instruct: it is ended failed, named, and nothing is minted for it', async () => {
    const r = await rig();
    // A titling dispatch naming no session builds nothing; what its row carries does not stand in.
    r.queued('run_bare', TITLING_TASK, null);
    r.queued('run_blank', TITLING_TASK, '   ');
    r.queued('run_told', TITLING_TASK, 'title session s1');
    const before = r.credentials();
    // One claim ends every such row it meets and answers from what is left; a
    // queue of them drains in one poll rather than one row per poll interval.
    expect(await r.claim(NOW + 1)).toEqual({ claimed: false, reason: 'no_work' });
    expect(r.row('run_bare')).toEqual({ status: 'failed', error: uninstructedError(TITLING_TASK), instruction: null });
    expect(r.row('run_blank').status).toBe('failed');
    expect(r.row('run_told')).toMatchObject({ status: 'failed', error: uninstructedError(TITLING_TASK) });
    expect(r.credentials()).toBe(before);
  });
});
