import { describe, expect, it } from 'bun:test';
import { decisionContract } from '@goondocks/myco-shared/decision-contract';
import type { OutboundFetch, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { readAttention } from '@myco-server-worker/core/attention.js';
import { askDecision, readDecisionState } from '@myco-server-worker/core/decision/decisions.js';
import { decisionSwitches } from '@myco-server-worker/core/decision/switches.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { DecisionUnavailable } from '@myco-server-worker/core/decision/provider.js';
import { DECISION_MODELS, PreparedDecision } from '@myco-server-worker/core/decision/questions.js';
import worker from '@myco-server-worker/index.js';
import { callTool } from '@myco-server-worker/mcp/server.js';
import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { CAPTURE_TEXT, MASKED_TEXT } from '../helpers/secret-corpus.js';
import { servedAnswer } from '../helpers/served-answer.js';
import { asCaller } from './helpers/capture.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { issueMemberToken } from './helpers/member-token.js';
import { asOwner, asOwnerPut, MEMBER_SUB, OWNER_ENV, seedMemberRoleAccount } from './helpers/owner.js';

const KEY = 'typesafe-test-key-0123456789abcdefghijkl';
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const note = (body: string) => ({ line: 'A note', body });
const ask = (text: string, count = 1) => ({ use: 'prompt_notes' as const, subject: text, items: Array.from({ length: count }, (_item, index) => note(`${index}: ${text}`)) });

interface Sent { model: string; state: Record<string, any>; questions: Record<string, { instructions: string }> }
/** Scores each item by the number its body starts with, so an answer shows the order it came back in. */
const answer = (sent: Sent, model?: string) => ({ ...(model === undefined ? {} : { model }), usage: { input_tokens: 1000, output_tokens: 1 },
  answers: Object.fromEntries(Object.keys(sent.questions).map((id, index) => [id, { type: 'noul', noul: (parseInt((sent.state.notes?.[index] ?? sent.state.note).body, 10) + 1) / 100 }])) });

/** A server whose TypeSafe address answers `reply`, on Cloudflare with the included model or self-hosted without one. */
function server({ included = true, reply = (sent: Sent): Response => Response.json(answer(sent, 'jev-1.16.0')), clef = (sent: Sent): unknown => answer(sent) } = {}) {
  const f = sqliteEnv();
  const typesafe: Array<{ url: string; key: string | null; body: Sent }> = [];
  const binding: Array<{ model: string; input: Sent }> = [];
  if (included) f.env.AI = { run: async (model: string, input: Sent) => { binding.push({ model, input }); return clef(input); } };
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
    expect(await askDecision(s.env, ask(CAPTURE_TEXT, 2), NOW)).toMatchObject({ kind: 'answered', provider: 'clef', model: 'clef', probabilities: [0.01, 0.02] });
    expect(s.binding.map(({ model, input }) => [model, input.state.note.body, Object.keys(input.questions).length])).toEqual([0, 1].map((index) => ['@cf/cloudflare/clef', `${index}: ${MASKED_TEXT}`.slice(0, 3000), 1]));
    expect(s.typesafe).toEqual([]);
    expect(s.sqlite.query('SELECT * FROM decision_hour').all()).toEqual([
      { hour: NOW - NOW % HOUR, decision_use: 'prompt_notes', provider: 'clef', model: 'clef', requests: 2, items: 2, input_tokens: 2000, cost_usd: expect.closeTo(0.00048, 8), unmeasured: 0 }]);
    expect((await s.state()).spend.rows).toMatchObject([{ provider: 'clef', requests: 2, items: 2 }]);
  });

  it('asks Jev ten items in one request with the stored key, every text masked, and shows the key nowhere', async () => {
    const s = server();
    const off = { search_order: false, same_lesson: false };
    expect(await decisionSwitches(s.env)).toEqual(off);
    await s.secrets.put('typesafe', KEY, 'test', NOW);
    expect(await decisionSwitches(s.env)).toEqual({ search_order: true, same_lesson: true });
    const result = await askDecision(s.env, ask(`${CAPTURE_TEXT}\n${KEY}`, 10), NOW);
    expect(result).toMatchObject({ kind: 'answered', provider: 'jev', model: 'jev-1.16.0', probabilities: Array.from({ length: 10 }, (_item, index) => (index + 1) / 100) });
    expect(s.typesafe.map(({ url, key, body }) => [url, key, body.model, Object.keys(body.questions).length])).toEqual([
      ['https://api.typesafe.ai/v1/systemone', `Bearer ${KEY}`, 'jev-1.16.0', 10]]);
    const [{ body }] = s.typesafe as [typeof s.typesafe[number]];
    const masked = `${MASKED_TEXT}\n${'*'.repeat(KEY.length)}`;
    expect(body.state.prompt).toBe(masked);
    expect(body.state.notes[0].body).toBe(`0: ${masked}`.slice(0, 3000));
    const state = await s.state();
    expect(standings(state)).toEqual({ jev: 'answering', clef: 'next' });
    expect(JSON.stringify(state)).not.toContain(KEY);
    expect(s.binding).toEqual([]);
  });

  it('holds Jev when its key is refused, asks the included model next, and asks Jev again at its retry time or with a new key', async () => {
    let refuses = true;
    const s = server({ reply: (sent) => refuses ? new Response('', { status: 401 }) : Response.json(answer(sent, 'jev-1.16.0')) });
    await s.secrets.put('typesafe', KEY, 'test', NOW);
    expect(await askDecision(s.env, ask('one'), NOW)).toEqual({ kind: 'unanswered', reason: 'provider_failed', provider: 'jev' });
    expect(s.binding).toEqual([]);
    expect(await s.state()).toMatchObject({ answering: 'clef', why: expect.stringContaining('refused the stored key'), providers: [{ id: 'jev', standing: 'held', hold: { reason: 'refused', since: NOW, retryAt: NOW + HOUR } }, { id: 'clef' }] });
    expect((await readAttention(s.env, NOW)).items).toContainEqual({ kind: 'decision_provider_held', tone: 'warn', provider: 'jev', reason: 'refused', answering: 'clef', since: NOW, needsKey: true });
    expect(await askDecision(s.env, ask('two'), NOW + 1)).toMatchObject({ kind: 'answered', provider: 'clef' });
    expect(s.typesafe).toHaveLength(1);
    await s.secrets.put('typesafe', `${KEY}-replaced`, 'test', NOW + 2);
    expect((await s.state()).answering).toBe('jev');
    await askDecision(s.env, ask(`three ${KEY}-replaced`), NOW + 3);
    expect(s.typesafe.at(-1)).toMatchObject({ key: `Bearer ${KEY}-replaced`, body: { state: { prompt: `three ${'*'.repeat(`${KEY}-replaced`.length)}` } } });
    refuses = false;
    expect(await askDecision(s.env, ask('four'), NOW + 3 + HOUR)).toMatchObject({ kind: 'answered', provider: 'jev' });
    expect(standings(await s.state())).toEqual({ jev: 'answering', clef: 'next' });
  });

  it('refuses a question outside its bounds before a held provider is asked again or anything is sent', async () => {
    const s = server({ reply: () => new Response('', { status: 503 }) });
    await s.secrets.put('typesafe', KEY, 'test', NOW);
    await askDecision(s.env, ask('one'), NOW);
    const later = NOW + HOUR;
    const held = (await s.state(later)).providers[0];
    for (const [question, reason] of [[ask('x', 11), 'too_many_items'], [ask('x', 0), 'no_items'], [ask(' '), 'empty_text'],
      [{ ...ask('x'), items: [{ line: '', body: ' ' }] }, 'empty_text'], [ask('x'.repeat(200_000)), 'too_long']] as const) {
      expect(await askDecision(s.env, question, later)).toEqual({ kind: 'refused', reason });
    }
    expect([s.typesafe.length, s.binding.length, (await s.state(later)).providers[0]]).toEqual([1, 0, held!]);
  });

  it('refuses a reply naming another kind of answer or another model, and still counts the request and what it used', async () => {
    const other = (sent: Sent) => ({ ...answer(sent), answers: { q0: { type: 'score', noul: 0.9 } } });
    for (const [reply, used] of [
      [other, { inputTokens: 1000, unmeasured: 0 }],
      [(sent: Sent) => answer(sent, 'clef-flash'), { inputTokens: 1000, unmeasured: 0 }],
      [(sent: Sent) => ({ ...other(sent), usage: { input_tokens: 10.5 } }), { inputTokens: 0, unmeasured: 1 }],
      [() => { throw new Error('no capacity'); }, { inputTokens: 0, unmeasured: 1 }],
    ] as const) {
      const s = server({ clef: reply });
      expect(await askDecision(s.env, ask('one'), NOW)).toEqual({ kind: 'unanswered', reason: 'provider_failed', provider: 'clef' });
      expect((await s.state()).spend.rows).toMatchObject([{ requests: 1, items: 1, ...used }]);
    }
  });

  it('keeps a hold through a retry that refuses only its text, and the longest wait failures at the same time ask for', async () => {
    let status = (sent: Sent): number => sent.state.prompt === 'key' ? 401 : 503;
    const s = server({ reply: (sent) => new Response('', { status: status(sent) }) });
    await s.secrets.put('typesafe', KEY, 'test', NOW);
    await Promise.all([askDecision(s.env, ask('busy'), NOW), askDecision(s.env, ask('key'), NOW), askDecision(s.env, ask('busy'), NOW)]);
    expect((await s.state()).providers[0]!.hold).toEqual({ reason: 'refused', since: NOW, retryAt: NOW + HOUR });
    status = () => 422;
    const due = NOW + HOUR;
    expect(await s.state(due)).toMatchObject({ answering: 'clef', askedAgain: 'jev' });
    expect(await askDecision(s.env, ask('one'), due)).toEqual({ kind: 'unanswered', reason: 'input_refused', provider: 'jev' });
    expect(await s.state(due)).toMatchObject({ answering: 'clef', askedAgain: null, providers: [{ hold: { reason: 'refused', since: NOW, retryAt: due + 60_000 } }, {}] });
    s.env.includedDecisionModel = async (request) => {
      throw new DecisionUnavailable(JSON.stringify(request.body.state).includes('3: two') ? { kind: 'quota', resetsAt: due + 5 * HOUR, detail: '4006' } : { kind: 'unreachable', detail: null });
    };
    await askDecision(s.env, ask('two', 10), due);
    expect((await s.state(due)).providers[1]!.hold).toEqual({ reason: 'quota', since: due, retryAt: due + 5 * HOUR });
  });

  it('lets only the server’s own mask make a request a provider takes', () => {
    // @ts-expect-error A plain body is not a prepared request.
    const plain: Parameters<NonNullable<ServerEnv['includedDecisionModel']>>[0] = { state: {}, questions: {}, items: 1 };
    // @ts-expect-error A function that masks nothing is not the server's mask.
    const unmasked = () => PreparedDecision.of(ask('one'), DECISION_MODELS.clef, (text: string) => text);
    expect([typeof plain, typeof unmasked]).toEqual(['object', 'function']);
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

  it('gives an admin the same server summaries by page and tool and refuses a member both', async () => {
    const f = sqliteEnv();
    seedMemberRoleAccount(f.sqlite);
    const tokens = { mem_machine_1: await issueMemberToken(f.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now()), mem_machine_2: await issueMemberToken(f.db, { memberId: 'mem_machine_2', machineId: 'machine_2' }, Date.now()) };
    for (const [path, op] of [['/api/decision-models', 'decision_models'], ['/api/decisions', 'decisions'], ['/api/storage', 'storage'], ['/api/agents', 'agents'], ['/api/server/update', 'server_update']] as const) {
      const read = async (sub?: string) => worker.fetch(await asOwner(f.db, path, sub), { ...f.env, ...OWNER_ENV });
      const tool = async (memberId: keyof typeof tokens, machineId: string) =>
        (await callTool(asCaller(f.serverEnv, { kind: 'member', memberId, machineId, tokenId: tokens[memberId].tokenId }, { projectId: 'proj_1', now: Date.now() }), 'myco_cortex', { op })).result;
      // Each read is stamped with its own instant.
      const still = ({ asOf: _asked, spend: _since, ...answer }: Record<string, unknown>) => answer;
      const page = servedAnswer({ path }, await (await read()).json() as Record<string, unknown>);
      expect(still(servedAnswer({ name: 'myco_cortex', args: { op } }, await tool('mem_machine_1', 'machine_1') as Record<string, unknown>))).toEqual(still(page));
      expect((await read(MEMBER_SUB)).status).toBe(403);
      await expect(tool('mem_machine_2', 'machine_2')).rejects.toMatchObject({ code: 'unknown_tool' });
    }
  });

  it('takes a wrong answer that names a later result or none, and refuses one that names the first', async () => {
    const f = sqliteEnv(), id = crypto.randomUUID();
    f.sqlite.run(`INSERT INTO decision_records(project_id,id,decided_at,decision_use,provider,model,question,items,acted) VALUES('proj_1',?,1,'search_order','jev','jev','q','[{},{}]',1)`, [id]);
    const say = async (body: Record<string, unknown>) => (await worker.fetch(await asOwnerPut(f.db, `/api/decisions/${id}/answer`, body), { ...f.env, ...OWNER_ENV })).status;
    expect([await say({ verdict: 'wrong', pick: 0 }), await say({ verdict: 'right', pick: 1 }), await say({ verdict: 'wrong', pick: 1 }), await say({ verdict: 'wrong', pick: -1 }), await say({ verdict: null })]).toEqual([400, 400, 200, 200, 200]);
  });

  it('asks the model an admin put first, falls back to the other, and says why', async () => {
    const s = server();
    await s.secrets.put('typesafe', KEY, 'test', NOW);
    expect(await s.state()).toMatchObject({ answering: 'jev', providers: [{ id: 'jev' }, { id: 'clef' }] });
    s.sqlite.run(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('decisions.first_model','"clef"',1,'owner')`);
    expect(await s.state()).toMatchObject({ answering: 'clef', why: 'Clef on Workers AI answers: it is first in the list.', providers: [{ id: 'clef' }, { id: 'jev', standing: 'next' }] });
    expect(await askDecision(s.env, ask('one'), NOW)).toMatchObject({ kind: 'answered', provider: 'clef' });
    expect(await askDecision(s.env, ask('one'), NOW, 'jev')).toMatchObject({ kind: 'answered', provider: 'jev' });
  });
});
