import { describe, expect, it } from 'bun:test';
import { decisionContract } from '@goondocks/myco-shared/decision-contract';
import type { OutboundFetch, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { readSignals } from '@myco-server-worker/core/signals/answer.js';
import { askDecision, readDecisionState } from '@myco-server-worker/core/decision/decisions.js';
import { decisionSwitches } from '@myco-server-worker/core/decision/switches.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { DECISION_MODELS, PreparedDecision } from '@myco-server-worker/core/decision/questions.js';
import worker from '@myco-server-worker/index.js';
import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { CAPTURE_TEXT, MASKED_TEXT } from '../helpers/secret-corpus.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { asOwnerPut, OWNER_ENV } from './helpers/owner.js';

const KEY = 'typesafe-test-key-0123456789abcdefghijkl';
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const ask = (text: string, count = 1) => ({ use: 'search_order' as const, subject: text, items: Array.from({ length: count }, (_item, index) => `${index}: ${text}`) });

interface Sent { model: string; state: Record<string, any>; questions: Record<string, { instructions: string }> }
/** Scores each item by the number its body starts with, so an answer shows the order it came back in. */
const answer = (sent: Sent, model?: string) => ({ ...(model === undefined ? {} : { model }), usage: { input_tokens: 1000, output_tokens: 1 },
  answers: Object.fromEntries(Object.keys(sent.questions).map((id, index) => [id, { type: 'noul', noul: (parseInt(sent.state.passages?.[index] ?? sent.state.passage, 10) + 1) / 100 }])) });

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
  it('asks Jev ten items in one request with the stored key, every text masked, and shows the key nowhere', async () => {
    const s = server();
    const off = { prompt_notes: false, search_order: false, same_lesson: false };
    expect(await decisionSwitches(s.env)).toEqual(off);
    await s.secrets.put('typesafe', KEY, 'test', NOW);
    expect(await decisionSwitches(s.env)).toEqual({ prompt_notes: true, search_order: true, same_lesson: true });
    const result = await askDecision(s.env, ask(`${CAPTURE_TEXT}\n${KEY}`, 10), NOW);
    expect(result).toMatchObject({ kind: 'answered', provider: 'jev', model: 'jev-1.16.0', probabilities: Array.from({ length: 10 }, (_item, index) => (index + 1) / 100) });
    expect(s.typesafe.map(({ url, key, body }) => [url, key, body.model, Object.keys(body.questions).length])).toEqual([
      ['https://api.typesafe.ai/v1/systemone', `Bearer ${KEY}`, 'jev-1.16.0', 10]]);
    const [{ body }] = s.typesafe as [typeof s.typesafe[number]];
    const masked = `${MASKED_TEXT}\n${'*'.repeat(KEY.length)}`;
    expect(body.state.question).toBe(masked.slice(0, 512));
    expect(body.state.passages[0]).toBe(`0: ${masked}`.slice(0, 2500));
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
    expect((await readSignals(s.env, NOW)).items).toContainEqual({ kind: 'decision_provider_held', key: '["jev"]', tone: 'warn', affects: null, standing: 'needs_person', step: 'replace_key', provider: 'jev', reason: 'refused', answering: 'clef', since: NOW, needsKey: true });
    expect(await askDecision(s.env, ask('two'), NOW + 1)).toMatchObject({ kind: 'answered', provider: 'clef' });
    expect(s.typesafe).toHaveLength(1);
    await s.secrets.put('typesafe', `${KEY}-replaced`, 'test', NOW + 2);
    expect((await s.state()).answering).toBe('jev');
    await askDecision(s.env, ask(`three ${KEY}-replaced`), NOW + 3);
    expect(s.typesafe.at(-1)).toMatchObject({ key: `Bearer ${KEY}-replaced`, body: { state: { question: `three ${'*'.repeat(`${KEY}-replaced`.length)}` } } });
    refuses = false;
    expect(await askDecision(s.env, ask('four'), NOW + 3 + HOUR)).toMatchObject({ kind: 'answered', provider: 'jev' });
    expect(standings(await s.state())).toEqual({ jev: 'answering', clef: 'next' });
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
      s.sqlite.run(`INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('decisions.search_order','true',1,'owner')`);
      expect(await askDecision(s.env, ask('one'), NOW)).toEqual({ kind: 'unanswered', reason: 'provider_failed', provider: 'clef' });
      expect((await s.state()).spend.rows).toMatchObject([{ requests: 1, items: 1, ...used }]);
    }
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

  it('holds a provider that refuses every text, asks the next, and never holds one that answers some', async () => {
    let answers = false;
    const s = server({ reply: (sent) => answers ? Response.json(answer(sent, 'jev-1.16.0')) : new Response('', { status: 400 }) });
    await s.secrets.put('typesafe', KEY, 'test', NOW);
    const put = async (at: number) => { const said = await askDecision(s.env, ask('one'), at); return said.kind === 'unanswered' ? said.reason : said.kind; };
    answers = true;
    expect(await put(NOW)).toBe('answered');
    answers = false;
    for (let i = 1; i <= 8; i += 1) expect(await put(NOW + i)).toBe('input_refused');
    // The hour after, nothing is answered.
    const later = NOW + HOUR;
    for (let i = 1; i <= 4; i += 1) expect(await put(later + i)).toBe('input_refused');
    expect(await put(later + 5)).toBe('provider_failed');
    expect(standings(await s.state())).toEqual({ jev: 'failed', clef: 'answering' });
    expect(await askDecision(s.env, ask('one'), later + 6)).toMatchObject({ kind: 'answered', provider: 'clef' });
  });

  it('takes a wrong answer that names a later result or none, and refuses one that names the first', async () => {
    const f = sqliteEnv(), id = crypto.randomUUID();
    f.sqlite.run(`INSERT INTO decision_records(project_id,id,decided_at,decision_use,provider,model,question,items,acted) VALUES('proj_1',?,1,'search_order','jev','jev','q','[{},{}]',1)`, [id]);
    const say = async (body: Record<string, unknown>) => (await worker.fetch(await asOwnerPut(f.db, `/api/decisions/${id}/answer`, body), { ...f.env, ...OWNER_ENV })).status;
    expect([await say({ verdict: 'wrong', pick: 0 }), await say({ verdict: 'right', pick: 1 }), await say({ verdict: 'wrong', pick: 1 }), await say({ verdict: 'wrong', pick: -1 }), await say({ verdict: null })]).toEqual([400, 400, 200, 200, 200]);
  });
});
