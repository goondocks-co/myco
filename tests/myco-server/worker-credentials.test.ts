import { setAgents } from './helpers/agents-list.js';
import { runningEnv as sqliteEnv } from './helpers/running-env.js';
import { runnerCredential, runnerWorker } from './helpers/worker-principal.js';
import { offeredHarness } from './helpers/offered-harness.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
/**
 * Which decrypted Deployment secrets leave the server on a claim.
 *
 * A claim answers a worker with the credential its harness reads, so this is
 * the surface that decides what one admin's claim discloses. The table saying
 * which provider a harness belongs to is asserted elsewhere; what is held here
 * is the code that READS it — a claim that opened every slot it holds would
 * satisfy a table assertion and disclose every provider key at once.
 */
import { describe, expect, it } from 'bun:test';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { ensureMember } from '@myco-server-worker/auth/enrollment.js';
import { claimNextRun } from '@myco-server-worker/core/harness.js';
import { harnessesReading } from '@goondocks/myco-shared/secret-slots';
import { HARNESS_MEMBER_ID } from '@myco-server-worker/constants.js';
import { turnOnGatedCapabilities } from './helpers/fixtures.js';
import { HARNESS_CREDENTIALS, credentialEnvFor } from '@goondocks/myco-shared/harness-providers';

const NOW = 1_800_000_000_000;
const WRAP_KEY = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
const API_KEY = 'sk-ant-TEST-API-KEY-VALUE-0001';
const OAT = 'sk-ant-oat01-TEST-SUBSCRIPTION-TOKEN';
const OPENAI_KEY = 'sk-openai-TEST-KEY-VALUE-0002';
const CODEX_KEY = 'sk-codex-TEST-KEY-VALUE-0003';

async function fixture() {
  const e = sqliteEnv();
  turnOnGatedCapabilities(e.sqlite);
  const env = serverEnvFromBindings({ ...e.env, SECRET_WRAP_KEY: { get: async () => WRAP_KEY } } as never);
  e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('myco-agent', 'a', 'built-in', 1, ?)`, [NOW]);
  e.sqlite.run(`INSERT OR IGNORE INTO members (id, label, created_at, role) VALUES (?, 'harness runtime', ?, 'member')`, [HARNESS_MEMBER_ID, NOW]);
  await ensureMember(e.db, 'mem_w', NOW, 'admin', 'a worker');
  const token = (await runnerCredential(e.db, 'm1', NOW)).tokenId;
  const secrets = deploymentSecretStore(env.db, env.wrappingKey);
  const settings = settingsWriter(e.db);
  await settings.setLeaf('agent.tasks', { 'title-summary': { reasoningLevel: 'default' } }, 'mem_w', NOW);
  const models: Record<string, { default?: string }> = { codex: { default: 'gpt-fixture' }, opencode: { default: 'anthropic/claude-fixture' } };
  const queue = (id: string) => e.sqlite.run(
    `INSERT INTO agent_runs (project_id, id, agent_id, task, status, queued_at, held_by, dispatch_spec, run_context, instruction)
     VALUES ('proj_1', ?, 'myco-agent', 'title-summary', 'queued', ?, 'worker', ?, ?, 'do it')`,
    [id, NOW, JSON.stringify({ serverUrl: 'https://s', params: { session_id: 'session', mode: 'claim' }, actor: 'deployment', timeoutSeconds: 300 }), JSON.stringify({ timeoutSeconds: 300 })],
  );
  /** What a claim hands the worker for this harness, against whatever secrets the Deployment holds. */
  const claimUnder = async (harness: string, at: number, source: 'deployment' | 'worker-login' = 'deployment') => {
    const slot = source === 'deployment' ? HARNESS_CREDENTIALS[harness]?.slot : null;
    await setAgents(e.db, [{ agent: harness, models: models[harness] ?? {}, ...(slot == null ? {} : { slot }) }], at);
    queue(`run_${harness}_${at}`);
    const outcome = await claimNextRun(env, { principal: runnerWorker(token, 'm1'), harnesses: [offeredHarness(harness)], now: at });
    expect(outcome.claimed).toBe(true);
    if (!outcome.claimed) throw new Error('unreachable');
    e.sqlite.run(`UPDATE agent_runs SET status = 'completed' WHERE id = ?`, [outcome.run.id]);
    return outcome.run.credentialEnv;
  };
  return { e, env, secrets, claimUnder, principal: runnerWorker(token, 'm1') };
}

describe('the credential a claim hands a worker', () => {
  it('never supplies an Anthropic subscription token as another agent API key', async () => {
    const f = await fixture();
    await f.secrets.put('anthropic', OAT, 'mem_w', NOW);
    expect(credentialEnvFor('opencode', OAT)).toEqual({});
    expect(await f.claimUnder('opencode', NOW + 1, 'worker-login')).toEqual({});
  });

  it('opens the chosen harness\'s own provider and no other, whatever else the Deployment holds', async () => {
    const f = await fixture();
    await f.secrets.put('anthropic', API_KEY, 'mem_w', NOW);
    await f.secrets.put('codex', CODEX_KEY, 'mem_w', NOW);
    await f.secrets.put('openai', OPENAI_KEY, 'mem_w', NOW);
    await f.secrets.put('openrouter', 'sk-or-TEST-KEY', 'mem_w', NOW);

    // A harness gets its own slot's key alone. A claim answering every slot the
    // Deployment holds would put every provider's key in one answer.
    expect(await f.claimUnder('claude-code', NOW + 1)).toEqual({ ANTHROPIC_API_KEY: API_KEY });
    expect(await f.claimUnder('codex', NOW + 2)).toEqual({ OPENAI_API_KEY: CODEX_KEY });
    expect(await f.claimUnder('opencode', NOW + 3)).toEqual({ ANTHROPIC_API_KEY: API_KEY });
  });

  it('never hands a Codex run the key stored for embeddings, and hands it the key stored for Codex runs (#1212)', async () => {
    const f = await fixture();
    expect(await f.claimUnder('codex', NOW + 1, 'worker-login')).toEqual({});
    // An OpenAI key stored for embeddings changes nothing a Codex claim answers: the run keeps the worker's own login.
    await f.secrets.put('openai', OPENAI_KEY, 'mem_w', NOW);
    expect(await f.claimUnder('codex', NOW + 2, 'worker-login')).toEqual({});
    // The key stored for Codex runs is the one a Codex run reads.
    await f.secrets.put('codex', CODEX_KEY, 'mem_w', NOW);
    expect(await f.claimUnder('codex', NOW + 3)).toEqual({ OPENAI_API_KEY: CODEX_KEY });
    // And removing it hands the run back to the worker's own login, not to the embedding key.
    await f.secrets.delete('codex', 'mem_w', NOW);
    expect(await f.claimUnder('codex', NOW + 4, 'worker-login')).toEqual({});
  });
});

it('lets no harness read a slot the embedding provider reads', () => {
  for (const slot of ['openai', 'openrouter'] as const) expect(harnessesReading(slot)).toEqual([]);
});
