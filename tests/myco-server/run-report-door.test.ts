import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { recordDispatch } from '@myco-server-worker/db/runs/claim.js';
import { acceptedActions } from '@myco-server-worker/core/run-postconditions.js';
import { issueMemberToken } from './helpers/member-token.js';
import { memberPost, sqliteEnv, turnOnGatedCapabilities } from './helpers/fixtures.js';
import { MASKED_SERVER_VALUE, SERVER_VALUE } from '../helpers/secret-corpus.js';

const TASK = 'embedding-reconcile';

async function runningRun() {
  const f = sqliteEnv();
  const now = Date.now();
  turnOnGatedCapabilities(f.sqlite);
  await ensureMember(f.db, HARNESS_MEMBER_ID, now, 'member', 'harness');
  f.sqlite.run("INSERT INTO agents(id,name,source,enabled,created_at) VALUES('myco-agent','Myco','built-in',1,0)");
  const holder = await issueMemberToken(f.db, { memberId: HARNESS_MEMBER_ID, machineId: 'machine_1' }, now);
  await recordDispatch(f.db, { projectId: 'proj_1' }, { id: 'run_1', agentId: 'myco-agent', task: TASK, provider: null, model: null,
    runContext: JSON.stringify({ timeoutSeconds: 120 }), startedAt: now, dispatchedBy: holder.tokenId, dryRun: true });
  f.sqlite.run("UPDATE agent_runs SET status = 'running' WHERE id = 'run_1'");
  f.env.SESSION_SECRET = SERVER_VALUE;
  const report = async (action: string) => {
    const response = await worker.fetch(memberPost(holder.token, { runId: 'run_1', agentId: 'myco-agent', action, summary: SERVER_VALUE, details: SERVER_VALUE, audit: { steps: ['checked'], reasoning: SERVER_VALUE } }, '/runs/report'), f.env);
    return await response.json() as Record<string, unknown>;
  };
  const reports = () => f.sqlite.query("SELECT action,summary,details,json_extract(audit,'$.reasoning') AS reasoning FROM agent_reports WHERE run_id = 'run_1'").all();
  return { f, report, reports };
}

describe('a report on the run route', () => {
  it('stores the text of a report with this server\'s secrets masked', async () => {
    const { f, report, reports } = await runningRun();
    try {
      const [action] = acceptedActions(TASK)!;
      expect(await report(action!)).toMatchObject({ persisted: true, recorded: true });
      expect(reports()).toEqual([{ action, summary: MASKED_SERVER_VALUE, details: MASKED_SERVER_VALUE, reasoning: MASKED_SERVER_VALUE }]);
    } finally { f.sqlite.close(); }
  });
});
