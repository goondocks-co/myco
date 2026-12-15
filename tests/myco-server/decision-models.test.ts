import { describe, expect, it } from 'bun:test';
import { decisionContract } from '@goondocks/myco-shared/decision-contract';
import type { OutboundFetch, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { readAttention } from '@myco-server-worker/core/attention.js';
import { askDecision, readDecisionState } from '@myco-server-worker/core/decision/decisions.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import worker from '@myco-server-worker/index.js';
import { callTool } from '@myco-server-worker/mcp/server.js';
import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { CAPTURE_TEXT, MASKED_TEXT } from '../helpers/secret-corpus.js';
import { servedAnswer } from '../helpers/served-answer.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { asOwner, MEMBER_SUB, OWNER_ENV, seedMemberRoleAccount } from './helpers/owner.js';

const KEY = 'typesafe-test-key-0123456789abcdefghijkl';
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const note = (body: string) => ({ line: 'A note', body });
const ask = (text: string, count = 1) => ({ use: 'prompt_notes' as const, subject: text, items: Array.from({ length: count }, (_item, index) => note(`${index}: ${text}`)) as [ReturnType<typeof note>] });

interface Sent { model: string; state: Record<string, any>; questions: Record<string, { instructions: string }> }
const answer = (sent: Sent, model?: string) => ({ ...(model === undefined ? {} : { model }), usage: { input_tokens: 1000, output_tokens: 1 },
  answers: Object.fromEntries(Object.keys(sent.questions).map((id, index) => [id, { type: 'noul', noul: (index + 1) / 100 }])) });

/** A server whose TypeSafe address answers `reply`, on Cloudflare with the included model or self-hosted without one. */
function server({ included = true, reply = (sent: Sent): Response => Response.json(answer(sent, 'jev-1.14.0')) } = {}) {
  const f = sqliteEnv();
  const typesafe: Array<{ url: string; key: string | null; body: Sent }> = [];
  const binding: Array<{ model: string; input: Sent }> = [];
  if (included) f.env.AI = { run: async (model: string, input: Sent) => { binding.push({ model, input }); return answer(input); } };
  const outbound: OutboundFetch = async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Sent;
    typesafe.push({ url: String(url), key: new Headers(init?.headers).get('authorization'), body });
    return reply(body);
  };
  const wrappingKey = wrappingKeyFromText(async () => btoa(String.fromCharCode(...new Uint8Array(32).fill(7))), 'test');
  const env: ServerEnv = { ...f.serverEnv, outbound, wrappingKey };
  const state = async (now = NOW) => decisionContract.answer.parse(await readDecisionState(env, now));
  return { ...f, env, typesafe, binding, state, secrets: deploymentSecretStore(f.db, wrappingKey) };
}
const standings = (state: Awaited<ReturnType<ReturnType<typeof server>['state']>>) => Object.fromEntries(state.providers.map((provider) => [provider.id, provider.hold?.reason ?? provider.standing]));

describe('decision models', () => {
  it('asks the included model one item a request when no TypeSafe key is stored, and records the hour’s use and cost', async () => {
    const s = server();
    expect(await s.state()).toMatchObject({ answering: 'clef', why: expect.stringContaining('no TypeSafe key is stored') });
    expect(await askDecision(s.env, ask('Fix the retry', 2), NOW)).toEqual({ kind: 'answered', provider: 'clef', model: 'clef', probabilities: [0.01, 0.01] });
    expect(s.binding.map(({ model, input }) => [model, input.state.note.body, Object.keys(input.questions).length])).toEqual([['@cf/cloudflare/clef', '0: Fix the retry', 1], ['@cf/cloudflare/clef', '1: Fix the retry', 1]]);
    expect(s.typesafe).toEqual([]);
    expect(s.sqlite.query('SELECT * FROM decision_hour').all()).toEqual([
      { hour: NOW - NOW % HOUR, decision_use: 'prompt_notes', provider: 'clef', model: 'clef', requests: 2, items: 2, input_tokens: 2000, cost_usd: expect.closeTo(0.00048, 8), unmeasured: 0 }]);
    expect((await s.state()).spend.rows).toMatchObject([{ provider: 'clef', requests: 2, items: 2 }]);
  });

  it('asks Jev ten items a request with the stored key, every text masked, and shows the key nowhere', async () => {
    const s = server();
    await s.secrets.put('typesafe', KEY, 'test', NOW);
    const result = await askDecision(s.env, ask(`${CAPTURE_TEXT}\n${KEY}`, 12), NOW);
    expect(result).toMatchObject({ kind: 'answered', provider: 'jev', model: 'jev-1.14.0' });
    expect(result.kind === 'answered' && result.probabilities.length).toBe(12);
    expect(s.typesafe.map(({ url, key, body }) => [url, key, body.model, Object.keys(body.questions).length])).toEqual([
      ['https://api.typesafe.ai/v1/systemone', `Bearer ${KEY}`, 'jev-1.14.0', 10], ['https://api.typesafe.ai/v1/systemone', `Bearer ${KEY}`, 'jev-1.14.0', 2]]);
    const [{ body }] = s.typesafe as [typeof s.typesafe[number]];
    const masked = `${MASKED_TEXT}\n${'*'.repeat(KEY.length)}`;
    expect(body.state.prompt).toBe(masked);
    expect(body.state.notes[0].body).toBe(`0: ${masked}`.slice(0, 3000));
    expect(body.questions.q1!.instructions).toContain('`notes[1]`');
    const state = await s.state();
    expect(standings(state)).toEqual({ jev: 'answering', clef: 'next' });
    expect(JSON.stringify(state)).not.toContain(KEY);
    expect(s.binding).toEqual([]);
  });

  it('holds Jev when its key is refused, asks the included model next, and asks Jev again at its retry time or with a new key', async () => {
    let refuses = true;
    const s = server({ reply: (sent) => refuses ? new Response('', { status: 401 }) : Response.json(answer(sent, 'jev-1.14.0')) });
    await s.secrets.put('typesafe', KEY, 'test', NOW);
    expect(await askDecision(s.env, ask('one'), NOW)).toEqual({ kind: 'unanswered', reason: 'provider_failed', provider: 'jev' });
    expect(s.binding).toEqual([]);
    expect(await s.state()).toMatchObject({ answering: 'clef', why: expect.stringContaining('refused the stored key'), providers: [{ id: 'jev', standing: 'held', hold: { reason: 'refused', since: NOW, retryAt: NOW + HOUR } }, { id: 'clef' }] });
    expect((await readAttention(s.env, NOW)).items).toContainEqual({ kind: 'decision_provider_held', tone: 'warn', provider: 'jev', reason: 'refused', answering: 'clef', since: NOW, needsKey: true });
    expect(await askDecision(s.env, ask('two'), NOW + 1)).toMatchObject({ kind: 'answered', provider: 'clef' });
    expect(s.typesafe).toHaveLength(1);
    await s.secrets.put('typesafe', `${KEY}-replaced`, 'test', NOW + 2);
    expect((await s.state()).answering).toBe('jev');
    await askDecision(s.env, ask('three'), NOW + 3);
    refuses = false;
    expect(await askDecision(s.env, ask('four'), NOW + 3 + HOUR)).toMatchObject({ kind: 'answered', provider: 'jev' });
    expect(standings(await s.state())).toEqual({ jev: 'answering', clef: 'next' });
  });

  it('holds Jev when a stored key is removed, and keeps asking it after it refuses only one text', async () => {
    const s = server({ reply: () => new Response('', { status: 422 }) });
    await s.secrets.put('typesafe', KEY, 'test', NOW);
    expect(await askDecision(s.env, ask('one'), NOW)).toEqual({ kind: 'unanswered', reason: 'input_refused', provider: 'jev' });
    expect((await s.state()).answering).toBe('jev');
    await s.secrets.delete('typesafe', 'test', NOW);
    expect(standings(await s.state())).toEqual({ jev: 'removed', clef: 'answering' });
  });

  it('answers that no provider is there on a self-hosted server with no key, and sends nothing while a stored key cannot be read', async () => {
    const s = server({ included: false });
    expect(await askDecision(s.env, ask('one'), NOW)).toEqual({ kind: 'unanswered', reason: 'no_provider', provider: null });
    const state = await s.state();
    expect([state.answering, standings(state)]).toEqual([null, { jev: 'no_key', clef: 'not_offered' }]);
    const hosted = server();
    await hosted.secrets.put('openai', KEY, 'test', NOW);
    hosted.sqlite.run("UPDATE deployment_secrets SET ciphertext='AAAA'");
    expect(await askDecision(hosted.env, ask('one'), NOW)).toEqual({ kind: 'unanswered', reason: 'store_unreadable', provider: null });
    expect([(await hosted.state()).answering, hosted.binding]).toEqual([null, []]);
  });

  it('gives its state to an admin by page and tool alike, and refuses a member both', async () => {
    const f = sqliteEnv();
    seedMemberRoleAccount(f.sqlite);
    const path = '/api/decision-models';
    const read = async (sub?: string) => worker.fetch(await asOwner(f.db, path, sub), { ...f.env, ...OWNER_ENV });
    const tool = async (memberId: string, machineId: string) => {
      const { tokenId } = await issueMemberToken(f.db, { memberId, machineId }, Date.now());
      return (await callTool({ env: f.serverEnv, projectId: 'proj_1', now: Date.now(), principal: { kind: 'member', memberId, machineId, tokenId } }, 'myco_cortex', { op: 'decision_models' })).result;
    };
    const page = servedAnswer({ path }, await (await read()).json() as Record<string, unknown>);
    expect(page).toMatchObject({ answering: null });
    const told = servedAnswer({ name: 'myco_cortex', args: { op: 'decision_models' } }, await tool('mem_machine_1', 'machine_1') as Record<string, unknown>);
    expect(told.providers).toEqual(page.providers);
    expect((await read(MEMBER_SUB)).status).toBe(403);
    await expect(tool('mem_machine_2', 'machine_2')).rejects.toMatchObject({ code: 'unknown_tool' });
  });
});
