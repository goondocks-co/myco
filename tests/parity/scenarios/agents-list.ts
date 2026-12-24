import { expect } from 'bun:test';
import { AGENT_TEST_CAPABILITY, NAMED_LOGIN_CAPABILITY, TEST_STEPS } from '@goondocks/myco-shared/agents-list';
import { credentialEnvFor } from '@goondocks/myco-shared/harness-providers';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { offeredHarness } from '../../myco-server/helpers/offered-harness.ts';
import { type ParityScenario } from '../harness.ts';
import { browser, client, person, registerRunner } from '../clients/identity.ts';
import { owner } from '../clients/requests.ts';
import { askTitle, captureSession, runDetail } from '../clients/runs.ts';

/** One list says who does Myco's work: a login is tested, saved and used, and its work moves on when it fails. */
export const agentsList: ParityScenario = {
  name: 'agents and logins: a tested login takes work, a failed one hands it to the next entry, and no other key is ever used',
  dedicated: { timeoutMs: 240_000 },
  async run(target) {
    const { runnerId, token } = await registerRunner(target, target.ownerHeaders(), 'agents-list');
    const post = async (path: string, body: unknown) => { const answer = await client(target, path, body, token); expect(answer.status).toBe(200); return answer.body as Record<string, any>; };
    const claim = () => post('/worker/claim', { harnesses: [offeredHarness('claude-code'), offeredHarness('codex')], capabilities: [...WORKER_CAPABILITIES, AGENT_TEST_CAPABILITY, NAMED_LOGIN_CAPABILITY] });
    const list = async () => (await owner(target, '/api/agents')).body;
    const save = async (entries: unknown[], acceptBilled: string[] = []) => owner(target, '/api/agents', { method: 'PUT', body: JSON.stringify({ revision: (await list()).revision, entries, acceptBilled }) });
    /** Tries Claude Code with a new key, as the runner does: the key reaches it alone, and the test names the login. */
    const tested = async (value: string) => {
      const asked = await owner(target, '/api/agents/tests', { method: 'POST', body: JSON.stringify({ agent: 'claude-code', login: { kind: 'api-key', name: 'Parity key', value }, runnerId }) });
      expect(asked.status).toBe(200); expect(JSON.stringify(asked.body)).not.toContain(value);
      expect(await claim()).toMatchObject({ claimed: true, test: { testId: asked.body.id }, credentialEnv: credentialEnvFor('claude-code', value) });
      await post(`/worker/agent-tests/${asked.body.id}`, { done: TEST_STEPS, state: 'worked' });
      return { testId: asked.body.id as string, loginId: asked.body.loginId as string };
    };
    let sessions = 0;
    const work = async () => { const session = `agents-list-${++sessions}`; await captureSession(target, session, 'Title this session'); return askTitle(target, session); };
    const end = (run: any, over: Record<string, unknown>) => post('/worker/end', { projectId: target.projectId, runId: run.id, attemptId: run.attemptId, ...over });

    expect((await claim()).claimed).toBe(false);
    // A key kept for quick jobs is no login of an agent's.
    expect((await owner(target, '/api/secrets/openai', { method: 'PUT', body: JSON.stringify({ value: 'sk-parity-quick-jobs-key-0001' }) })).status).toBe(200);
    const own = (await list()).entries.map(({ id, agent }: { id: string; agent: string }) => ({ id, agent }));
    expect(own.map(({ agent }: { agent: string }) => agent)).toEqual(['claude-code', 'codex']);

    const key = 'sk-ant-api03-parity-agents-list-key', { testId, loginId } = await tested(key);
    const entries = [{ testId, agent: 'claude-code' }, ...own];
    expect(await save(entries)).toMatchObject({ status: 409, body: { reason: 'billed_login_not_accepted', logins: [{ id: loginId }] } });
    expect((await save(entries, [loginId])).status).toBe(200);
    expect(JSON.stringify(await list())).not.toContain(key);
    const reader = await person(target, '477101', { login: 'reader' });
    expect((await browser(target, '/api/agents', reader.session)).status).toBe(403);

    await work();
    const { run: first } = await claim();
    expect(first).toMatchObject({ harness: 'claude-code', login: { id: loginId, kind: 'api-key' }, credentialEnv: credentialEnvFor('claude-code', key) });
    expect(await end(first, { status: 'failed', error: 'the harness stopped: error (invalid_key)' })).toMatchObject({ ended: true });
    const { run: second } = await claim();
    expect(second).toMatchObject({ harness: 'claude-code', credentialEnv: {} });
    expect((await runDetail(target, second.id)).run.payment).toMatchObject({ payer: 'own', movedFrom: 'login_failed:claude-code:api-key:invalid_key' });
    await end(second, { status: 'failed', error: 'the worker stopped before completing the task' });

    // With Codex alone on the list its own sign-in does the work, and the quick jobs' OpenAI key is not handed to it.
    expect((await save([own[1]])).status).toBe(200);
    await work();
    expect((await claim()).run).toMatchObject({ harness: 'codex', credentialEnv: {} });
  },
};
