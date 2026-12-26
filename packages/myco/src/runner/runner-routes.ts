/**
 * The Deployment's runner-authenticated routes a runner calls outside its claim loop: the contact read and the
 * credential rotation. Both present the runner's own bearer on the Deployment-scoped headers a worker sends, name
 * no Project, and are classified by the member classifier.
 */
import { deviceRefusal } from '@goondocks/myco-shared/member-protocol';
import { runnerRequest, RUNNER_REQUEST_TIMEOUT_MS } from './request.js';
import { memberServerDialUrl } from '../member/server-url.js';
import { classifyEventAnswer, credentialFetch, ServerClient, type FetchLike, type Outcome } from '../member/transport.js';
import type { RunnerUpdateContact } from './update.js';

export const RUNNER_CONTACT_PATH = '/runners/contact';
/** Where a runner gives back the job it stopped to update its machine. A server that serves no such route gets it back when its lease ends. */
export const RUNNER_HAND_BACK_PATH = '/worker/hand-back';
export const RUNNER_POLL_PATH = '/auth/runner/poll';
export { RUNNER_ROTATE_PATH } from '../member/transport.js';
const JSON_CONTENT_TYPE = 'application/json';

/** What a runner tells the Deployment about itself on contact. Reported only; it authenticates nothing. */
export interface RunnerMetadata {
  machineId?: string;
  os?: string;
  version?: string;
  update?: RunnerUpdateContact;
}

/** The runner and credential a contact answer names. */
export interface RunnerContact {
  runner: { id: string; name: string; deploymentId: string };
  credential: { id: string; expiresAt: number; refreshAfter: number };
}

/** Send one runner route request under `token`, and classify the answer. */
export async function postRunnerRoute(serverUrl: string, token: string, path: string, body: unknown, fetchImpl: FetchLike = globalThis.fetch, signal?: AbortSignal, mycoHome?: string): Promise<Outcome> {
  const client = new ServerClient({ serverUrl, token }, fetchImpl, { mycoHome });
  try {
    const raw = await runnerRequest(bounded => client.request('POST', path, {
      body: JSON.stringify(body), headers: { 'content-type': JSON_CONTENT_TYPE },
      budget: { signal: bounded, connectTimeoutMs: RUNNER_REQUEST_TIMEOUT_MS, requestTimeoutMs: RUNNER_REQUEST_TIMEOUT_MS }, scope: 'deployment',
    }), signal);
    return classifyEventAnswer(raw);
  } catch (error) {
    return classifyEventAnswer({ kind: 'transport', detail: error instanceof Error ? error.message : String(error) });
  }
}

/** Read a contact answer's runner and credential, or null where the body is not that shape. */
export function parseContact(body: Record<string, unknown>): RunnerContact | null {
  const runner = body.runner as Record<string, unknown> | null | undefined;
  const credential = body.credential as Record<string, unknown> | null | undefined;
  if (runner == null || credential == null) return null;
  if (typeof runner.id !== 'string' || typeof runner.name !== 'string' || typeof runner.deploymentId !== 'string') return null;
  if (typeof credential.id !== 'string' || typeof credential.expiresAt !== 'number' || typeof credential.refreshAfter !== 'number') return null;
  return {
    runner: { id: runner.id, name: runner.name, deploymentId: runner.deploymentId },
    credential: { id: credential.id, expiresAt: credential.expiresAt, refreshAfter: credential.refreshAfter },
  };
}

/** Contact the Deployment as the runner holding `token`. */
export function contactRunner(serverUrl: string, token: string, metadata: RunnerMetadata, fetchImpl?: FetchLike, mycoHome?: string): Promise<Outcome> {
  return postRunnerRoute(serverUrl, token, RUNNER_CONTACT_PATH, metadata, fetchImpl, undefined, mycoHome);
}

export type Committed =
  | { kind: 'committed'; contact: RunnerContact }
  | { kind: 'not-committed' }
  | { kind: 'unknown'; detail: string };

/** Whether the Deployment holds this candidate as a runner's credential: a contact it answers means the registration committed; a refusal of the bearer means it did not. */
export async function committedWith(serverUrl: string, candidate: string, metadata: RunnerMetadata, fetchImpl: FetchLike | undefined, mycoHome: string): Promise<Committed> {
  const outcome = await contactRunner(serverUrl, candidate, metadata, fetchImpl, mycoHome);
  switch (outcome.class) {
    case 'acked': {
      const contact = parseContact(outcome.body);
      return contact === null ? { kind: 'unknown', detail: 'the Deployment answered the contact in a shape this runner does not read' } : { kind: 'committed', contact };
    }
    case 'unauthorized': return { kind: 'not-committed' };
    case 'retry': return { kind: 'unknown', detail: outcome.detail };
    case 'slow': return { kind: 'unknown', detail: outcome.detail };
    case 'route_missing': return { kind: 'unknown', detail: 'the Deployment serves no runner routes at this address' };
    case 'protocol': return { kind: 'unknown', detail: `the Deployment speaks member protocol ${outcome.serverProtocol ?? '?'}` };
    case 'deferred':
    case 'parked':
    case 'refused':
    case 'reslice': return { kind: 'unknown', detail: `the Deployment refused the contact (${outcome.class})` };
  }
}

/** What the Deployment says of a registration's device grant: still open to approval, settled one way or the other, or not told. */
export type RegistrationGrant = { kind: 'open' } | { kind: 'settled' } | { kind: 'unknown'; detail: string };

/**
 * Ask after the device grant a registration was started under. Asking mints nothing and settles nothing. A grant that
 * is over may have been approved before it lapsed: `committedWith` tells the two apart.
 */
export async function registrationGrant(serverUrl: string, deviceCode: string, fetchImpl: FetchLike = globalThis.fetch, signal?: AbortSignal): Promise<RegistrationGrant> {
  let answer: Record<string, unknown> | null;
  try {
    answer = await runnerRequest(async bounded => {
      const response = await credentialFetch(fetchImpl, memberServerDialUrl(`${serverUrl}${RUNNER_POLL_PATH}`), {
        method: 'POST', headers: { 'content-type': JSON_CONTENT_TYPE }, body: JSON.stringify({ device_code: deviceCode }), signal: bounded,
      });
      return await response.json() as Record<string, unknown> | null;
    }, signal);
  } catch (error) { return { kind: 'unknown', detail: error instanceof Error ? error.message : String(error) }; }
  const { key } = deviceRefusal;
  const said = answer?.error;
  if (answer?.registered === true || said === key.expired_token || said === key.access_denied || said === key.invalid_grant) return { kind: 'settled' };
  if (said === key.authorization_pending || said === key.slow_down) return { kind: 'open' };
  return { kind: 'unknown', detail: 'the Deployment answered in a shape this runner does not read' };
}
