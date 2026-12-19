import { servedAnswer } from '../../helpers/served-answer.ts';
import { expect } from 'bun:test';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { offeredHarness } from '../../myco-server/helpers/offered-harness.ts';
import { expectPersisted, memberHeadersFor, type ParityTarget } from '../harness.ts';
import { registerRunner } from './identity.ts';
import { revisionHeaders } from '../settings-revision.ts';

export type RouteTarget = Pick<ParityTarget, 'url' | 'projectId' | 'ownerHeaders' | 'memberHeaders'>;
export interface Answer { status: number; body: any }
export interface ClaimedRun { id: string; task: string; attemptId: string; runToken: string; instruction?: string | null }
const json = { 'content-type': 'application/json' };

export async function owner<T = any>(target: RouteTarget, path: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
  const response = await fetch(`${target.url}${path}`, { ...init, headers: { ...target.ownerHeaders(), origin: target.url, ...json, ...(init.headers ?? {}) } });
  const text = await response.text(), body = text === '' ? null : JSON.parse(text);
  return { status: response.status, body: response.ok ? servedAnswer({ path, method: init.method }, body) : body };
}
/** Sends as a member's client does: a 429 with a bounded `Retry-After` (at most 60 s) is waited out and sent once more. */
export async function paced(send: () => Promise<Response>): Promise<Response> {
  const response = await send();
  if (response.status !== 429) return response;
  const seconds = Number(response.headers.get('retry-after'));
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 60) throw new Error('A parity request was rate limited with no bounded Retry-After');
  await response.body?.cancel(); await Bun.sleep(seconds * 1000);
  return send();
}
export async function event(target: RouteTarget, sessionId: string, kind: string, payload: Record<string, unknown>, createdAt = Date.now(), projectId = target.projectId, extra: { sentAt?: number; channel?: string; producer?: { adapter: string; version: string } } = {}): Promise<void> {
  await expectPersisted(await paced(() => fetch(`${target.url}/events`, { method: 'POST', headers: { ...target.memberHeaders({ 'x-myco-project': projectId }), ...json, ...(extra.sentAt === undefined ? {} : { 'x-myco-sent-at': String(extra.sentAt) }) }, body: JSON.stringify({ eventId: crypto.randomUUID(), sessionId, kind, createdAt, channel: extra.channel ?? 'cli', producer: extra.producer ?? { adapter: 'parity', version: '1' }, payload }) })), kind);
}
async function postJson<T>(target: RouteTarget, path: string, body: unknown, headers: Record<string, string>): Promise<T> {
  const response = await fetch(`${target.url}${path}`, { method: 'POST', headers: { ...headers, ...json }, body: JSON.stringify(body) });
  expect(response.status).toBe(200); return await response.json() as T;
}
async function toolCall<T>(headers: Record<string, string>, target: RouteTarget, name: string, args: Record<string, unknown>, projectId: string, refused: boolean | 'as answered' = false): Promise<T> {
  const body = await postJson<{ error?: unknown; result?: { isError?: boolean; structuredContent?: { result: T } } }>(target, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { project: projectId, ...args } } }, headers);
  const result = body.result!.structuredContent!.result; expect(body.error).toBeUndefined(); expect(body.result?.isError === true).toBe(refused === 'as answered' ? (result as { ok?: unknown } | null)?.ok === false : refused);
  return body.result?.isError ? result : servedAnswer({ name, args }, result);
}
export const mcp = <T = Record<string, unknown>>(target: RouteTarget, name: string, args: Record<string, unknown>, projectId = target.projectId): Promise<T> => toolCall<T>(target.memberHeaders({ 'x-myco-project': projectId }), target, name, args, projectId);
/** A member call the tool refuses: answered as a result flagged `isError`, whose result says why. */
export const mcpRefusal = (target: RouteTarget, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => toolCall(target.memberHeaders({ 'x-myco-project': target.projectId }), target, name, args, target.projectId, true);
export const runTool = <T = Record<string, unknown>>(target: RouteTarget, run: ClaimedRun, name: string, input: Record<string, unknown>) => toolCall<T>(memberHeadersFor(run.runToken, target.projectId), target, name, input, target.projectId, 'as answered');
const revisioned = async (target: RouteTarget, path: string, method: 'PUT' | 'DELETE', body?: unknown) => owner(target, path, { method, headers: await revisionHeaders(target, path), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
export const putSetting = (target: RouteTarget, leaf: string, value: unknown) => revisioned(target, `/api/settings/${leaf}`, 'PUT', { value });
export const resetSetting = (target: RouteTarget, leaf: string) => revisioned(target, `/api/settings/${leaf}`, 'DELETE');
export const putCapability = (target: RouteTarget, capability: string, enabled: boolean, projectId = target.projectId) => revisioned(target, `/api/projects/${projectId}/capabilities/${capability}`, 'PUT', { enabled });
/** Creates a Project as the dashboard does. The server names it: answers its id. */
export async function createProject(target: RouteTarget, name: string): Promise<string> {
  const made = await owner(target, '/api/projects', { method: 'POST', body: JSON.stringify({ name }) });
  expect(made.status).toBe(201); return made.body.projectId as string;
}
export async function archived(target: RouteTarget, projectId: string, body: () => Promise<void>): Promise<void> {
  expect((await owner(target, `/api/projects/${projectId}/archive`, { method: 'POST' })).status).toBe(200); try { await body(); } finally { expect((await owner(target, `/api/projects/${projectId}/unarchive`, { method: 'POST' })).status).toBe(200); }
}
export const wake = async (target: RouteTarget): Promise<void> => { expect((await owner(target, '/api/wake', { method: 'POST', body: '{}' })).status).toBe(200); };
export async function untilPublished<T>(target: RouteTarget, load: () => Promise<T>, ready: (value: T) => boolean, wakes = 8): Promise<T> {
  let value = await load(); for (let attempt = 0; attempt < wakes && !ready(value); attempt += 1) { await wake(target); value = await load(); } if (ready(value)) return value; throw new Error(`not ready after ${wakes} wakes: ${JSON.stringify(value).slice(0, 800)}`);
}
export const sessionDetail = (target: RouteTarget, sessionId: string, projectId = target.projectId): Promise<Answer> => owner(target, `/api/projects/${projectId}/sessions/${encodeURIComponent(sessionId)}`);
export async function allowWorkerClaims(target: RouteTarget): Promise<void> {
  expect((await putSetting(target, 'agent.budget.daily_usd', 1)).status).toBe(200);
}
const runners = new WeakMap<RouteTarget, ReturnType<typeof registerRunner>>();
export function parityRunner(target: RouteTarget) {
  const held = runners.get(target);
  if (held !== undefined) return held;
  const registration = registerRunner(target, target.ownerHeaders(), 'parity-worker-' + crypto.randomUUID());
  runners.set(target, registration);
  return registration;
}

export async function runnerHeaders(target: RouteTarget) {
  return memberHeadersFor((await parityRunner(target)).token, target.projectId);
}

export const claimRun = async (target: RouteTarget) => postJson<{ claimed: boolean; reason?: string; run?: ClaimedRun }>(target, '/worker/claim', { harnesses: [offeredHarness('claude-code')], capabilities: [...WORKER_CAPABILITIES] }, await runnerHeaders(target));
export const endRun = async (target: RouteTarget, run: ClaimedRun, costUsd = 0) => postJson<{ ended: boolean; status?: string; reason?: string }>(target, '/worker/end', { projectId: target.projectId, runId: run.id, attemptId: run.attemptId, status: 'completed', usage: { inputTokens: null, outputTokens: null, costUsd } }, await runnerHeaders(target));
