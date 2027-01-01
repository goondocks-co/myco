import { expect } from 'bun:test';
import { startedWith } from '@myco/member/session-lineage.js';
import { HYPHA } from '../../helpers/plugins.ts';
import { event, owner } from '../clients/requests.ts';
import { documentsPublished } from '../harness.ts';
import { pick, type RouteTarget, type SeedTarget } from './requests.ts';

/** Two sessions that hand work on through a plugin's tool: the one that gave it, and the one that was started with it. */
export interface LineageSeed { gave: string; started: string }

export async function seedLineage(target: SeedTarget, stamp: number): Promise<LineageSeed> {
  const { revision } = (await owner(target, '/api/plugins')).body;
  expect((await owner(target, '/api/plugins', { method: 'PUT', body: JSON.stringify({ manifest: JSON.stringify(HYPHA), replaces: null, revision }) })).status).toBe(200);
  const uid = `${crypto.randomUUID()}/T-1`, seed = { gave: `upgrade-gave-${stamp}`, started: `upgrade-started-${stamp}` };
  await event(target, seed.gave, 'session.start', { agent: 'claude-code', startedAt: stamp }, stamp);
  await event(target, seed.gave, 'tool.use', { toolCallId: crypto.randomUUID(), toolName: 'mcp__hypha__create_task', input: {}, output: JSON.stringify({ task: { uid, ask: 'Count the shelves' } }), success: true }, stamp + 1);
  await event(target, seed.started, 'session.start', { agent: 'claude-code', startedAt: stamp + 2, startedWith: startedWith({ BAGGAGE: `hypha.task=${encodeURIComponent(uid)}` }, ['hypha.task']) }, stamp + 2);
  await event(target, seed.started, 'prompt', { promptId: crypto.randomUUID(), text: 'Count the shelves', origin: 'user' }, stamp + 3);
  for (const session of Object.values(seed)) await documentsPublished(target, session);
  const told = (other: string, given: boolean) => [[other, [{ given, title: 'Count the shelves', through: 'hypha' }]]];
  expect(await observeLineage(target, seed)).toEqual({ gave: told(seed.started, true), started: told(seed.gave, false), opening: [{ origin: 'agent_dispatch', preview: 'Count the shelves' }] });
  return seed;
}

/** Who each session worked with, and whose words opened the one that was started with the work. */
export async function observeLineage(target: RouteTarget, seed: LineageSeed): Promise<Record<string, unknown>> {
  const session = (id: string) => `/api/projects/${target.projectId}/sessions/${id}`;
  const family = async (id: string) => ((await owner(target, `${session(id)}/family`)).body.workedWith?.rows ?? [])
    .map((row: any) => [row.session.sessionId, row.exchanges.map((one: unknown) => pick(one, ['given', 'title', 'through']))]);
  return { gave: await family(seed.gave), started: await family(seed.started),
    opening: ((await owner(target, `${session(seed.started)}/turns?origins=user,agent_dispatch`)).body.rows ?? []).map((row: unknown) => pick(row, ['origin', 'preview'])) };
}
