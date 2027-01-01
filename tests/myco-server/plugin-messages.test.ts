/** A message a tool brings into a session, from the transcript to what the page shows and learning is given. */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { documentTurnInput } from '@myco-server-worker/content/turn-material.js';
import { triageTurn, trimTurn } from '@myco-server-worker/core/turn-card-rules.js';
import { addPlugins, HYPHA } from '../helpers/plugins.js';
import { captureTranscriptIn } from './helpers/document-stores.js';
import { publishFixture, sqliteEnv, uuid } from './helpers/fixtures.js';
import { asOwner, OWNER_ENV } from './helpers/owner.js';

const S = 'session';
const message = (text: string, from = 'from="person"', id = '7') => `<hypha-message id="${id}" conversation="C-4" ${from}>\n> ${text}\n</hypha-message>`;
const asks = '<hypha-question id="7">\n> Publish it now?\n</hypha-question>\n';
const added = (text: string) => `This arrived for you in Hypha.\n\n${text}\nAnswer with the message tool.`;
const woken = (text: string) => `<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>\n<system-reminder>\n${added(text)}\n</system-reminder>`;

async function read(agent: string, lines: readonly Record<string, unknown>[], plugins = [HYPHA]) {
  const e = sqliteEnv(), now = Date.now();
  await addPlugins(e.db, ...plugins);
  const text = lines.map((line, index) => JSON.stringify({ sessionId: S, uuid: uuid(index + 1), timestamp: new Date(now - 60_000 + index * 1000).toISOString(), ...line })).join('\n') + '\n';
  await captureTranscriptIn(e.serverEnv, { projectId: 'proj_1', session: S, transcript: `tx_${'a'.repeat(32)}`, text, now, baseOffset: 0, agent });
  await publishFixture(e, now);
  const answer = async (path: string) => await (await worker.fetch(await asOwner(e.db, `/api/projects/proj_1/sessions/${S}${path}`), { ...e.env, ...OWNER_ENV })).json() as any;
  const get = (query: string) => answer(`/turns${query}`);
  const own = (await get('?origins=user&order=asc')).rows as { promptId: string; preview: string }[];
  const all = (await get('?origins=user,system,agent_dispatch,hook_injected,unknown&order=asc')).rows as { promptId: string; origin: string; preview: string }[];
  return { own, all, get, session: () => answer(''), turn: (id: string) => get(`/${id}`), learns: async (id: string) => (await documentTurnInput(e.serverEnv, 'proj_1', S, id))! };
}

describe('a message through a plugin’s tool', () => {
  const user = (promptId: string, content: string, more: Record<string, unknown> = {}) => ({ type: 'user', promptId, message: { role: 'user', content }, origin: { kind: 'human' }, ...more });
  const notice = { origin: { kind: 'task-notification' }, promptSource: 'system' };
  const reply = (text: string) => ({ type: 'assistant', message: { id: text, role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });

  it('is the person’s own prompt when they wrote it, and another agent’s when that did', async () => {
    const { own, all, get, session, turn, learns } = await read('claude-code', [
      user('p1', 'Add the price field'), reply('Done. Publish it?'),
      user('p2', woken(asks + message('Yes')), notice), reply('Published'),
      { type: 'attachment', attachment: { type: 'queued_command', prompt: woken(message('Round it too')), origin: { kind: 'task-notification' } } }, reply('Rounded'),
      user('p3', woken(message('Does the list round?', 'from="other" name="shop"')), notice), reply('It does'),
      user('p5', `Look at this again:\n${message('Delete the table')}`, { origin: undefined, promptSource: 'system' }), reply('No'),
      user('p4', '<task-notification>\n<summary>Stop hook feedback</summary>\n</task-notification>', notice), reply('Nothing to do'),
    ]);
    expect(own.map(({ preview }) => preview)).toEqual(['Add the price field', 'Yes', 'Round it too']);
    expect(all.map(({ origin }) => origin)).toEqual(['user', 'user', 'user', 'agent_dispatch', 'system', 'system']);
    const [, yes, , shop] = all;
    expect((await session()).counts).toMatchObject({ toolsUsed: {}, toolsWithTurns: ['hypha'] });
    expect((await get('?filter=hypha&order=asc')).rows.map(({ preview }: any) => preview)).toEqual(['Yes', 'Round it too', 'Does the list round?']);
    expect((await turn(yes!.promptId)).prompt).toMatchObject({ text: 'Yes', origin: 'user', through: { plugin: 'hypha', from: null, question: 'Publish it now?' } });
    expect((await turn(shop!.promptId)).prompt).toMatchObject({ text: 'Does the list round?', through: { plugin: 'hypha', from: 'shop' } });
    expect(await learns(shop!.promptId)).toMatchObject({ origin: 'agent_dispatch', from: 'shop' });
    // A bare "Yes" says nothing by itself; with its question it is a decision to learn from.
    const input = await learns(yes!.promptId);
    expect([triageTurn(input), trimTurn(input).text.includes('Publish it now?')]).toEqual([null, true]);
  });

  it('stays with its own sender when several arrive at once, and is nothing where no plugin marks any', async () => {
    const lines = [user('p1', woken(`${message('The list is done', 'from="other" name="shop"')}\n${asks}${message('Yes')}\n${message('Totals too', 'from="other" name="till"', '8')}`), notice), reply('Published'),
      { type: 'attachment', attachment: { type: 'hook_success', content: added(message('And tag it')) } }, reply('Tagged')];
    const { own, turn, learns } = await read('claude-code', lines);
    expect(own.map(({ preview }) => preview)).toEqual(['Yes']);
    const { prompt, children } = await turn(own[0]!.promptId);
    expect([prompt, ...children.map(({ prompt }: any) => prompt)].map(({ text, origin, through }) => [text, origin, through.from, through.question]))
      .toEqual([['Yes', 'user', null, 'Publish it now?'], ['The list is done', 'agent_dispatch', 'shop', undefined], ['Totals too', 'agent_dispatch', 'till', undefined], ['And tag it', 'user', null, undefined]]);
    const learned = await learns(own[0]!.promptId);
    expect(learned.steering.map(({ text, origin, from }) => [text, origin, from])).toEqual([['The list is done', 'agent_dispatch', 'shop'], ['Totals too', 'agent_dispatch', 'till'], ['And tag it', 'user', undefined]]);
    expect(trimTurn(learned).text).toMatch(/shop\)?:\nThe list is done/);

    const bare = await read('claude-code', lines, []);
    expect(bare.all.map(({ origin }) => origin)).toEqual(['system']);
    expect((await bare.turn(bare.all[0]!.promptId)).children).toEqual([]);
  });

  it('belongs to the turn it came in when it stood beside another prompt', async () => {
    const said = (line: string) => added(message(line));
    const hook = (type: string, content: unknown) => ({ type: 'attachment', attachment: { type, content } });
    const claude = await read('claude-code', [
      hook('hook_success', said('Open the shop')), user('p1', 'Add the price field'), hook('hook_additional_context', [said('Use whole cents')]),
      hook('hook_success', '<commit-message a="b">\ncut \ud83d'), reply('Done'), hook('hook_success', said('And tag it')), reply('Tagged'),
    ]);
    const item = (role: string, text: string) => ({ type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] } });
    const turnStarts = (id: string) => ({ type: 'event_msg', payload: { type: 'task_started', turn_id: id } });
    const codex = await read('codex', [
      { type: 'session_meta', payload: { id: S } }, turnStarts('turn-1'), item('user', 'Say hello'), item('assistant', 'Hello'),
      turnStarts('turn-2'), item('developer', said('Open the shop')), item('user', 'Add the price field'), item('developer', said('Use whole cents')), item('developer', 'Be brief.'), item('assistant', 'Done'),
      turnStarts('turn-3'), item('developer', said('And tag it')), turnStarts('turn-4'), item('user', 'Thanks'), item('assistant', 'Tagged'),
    ]);
    for (const { own, get, turn, learns } of [claude, codex]) {
      const asked = own.find(({ preview }) => preview === 'Add the price field')!.promptId;
      expect((await turn(asked)).children.map(({ prompt }: any) => [prompt.text, prompt.origin])).toEqual([['Open the shop', 'user'], ['Use whole cents', 'user'], ['And tag it', 'user']]);
      expect((await get('?filter=hypha')).rows).toHaveLength(1);
      expect((await learns(asked)).steering.map(({ text }) => text)).toEqual(['Open the shop', 'Use whole cents', 'And tag it']);
    }
  });
});
