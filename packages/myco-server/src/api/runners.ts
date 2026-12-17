import { agentSignInRefusal } from '@goondocks/myco-shared/vocabulary';
import { runnerCredentialChoiceAllowed, type RunnerAvailability } from '@goondocks/myco-shared/runner-fleet';
import { deploymentSummary, runnerAdministration, runnerOperation } from '../auth/operation-handler.js';
import { deviceAnswer, deviceError } from '../auth/device.js';
import { RunnerSignInUnavailable, RUNNER_NAME_PATTERN } from '../auth/runners.js';
import { WORKER_HEARTBEAT_MS, WORKER_POLL_IDLE_MS } from '../constants.js';
import { parseFleetPage } from '../core/fleet-page.js';
import { namedDevice } from './device.js';
import { objectBody, ok, type DecodedBody } from './scope.js';
/**
 * The runner protocol a runner credential speaks beside the worker control plane — its contact and its rotation —
 * and the dashboard's runner list and owner controls. Each route decodes its ask and words the answer.
 */

const REPORTED_ID = /^[A-Za-z0-9._-]{1,64}$/;
const REPORTED_TEXT_MAX = 128;

/** A reported metadata field this route keeps, or null where the runner sent none it can keep. */
function reported(value: unknown, shape: 'id' | 'text'): string | null {
  if (typeof value !== 'string') return null;
  if (shape === 'id') return REPORTED_ID.test(value) ? value : null;
  return value.trim().length > 0 && value.length <= REPORTED_TEXT_MAX && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) ? value : null;
}

/** `POST /runners/contact`: what a runner reports about its machine, answered with its registration, its credential's term and the cadence it keeps. */
export const handleRunnerContact = runnerOperation('contact', objectBody((body) => ({
  machineId: reported(body.machineId, 'id'), os: reported(body.os, 'text'), version: reported(body.version, 'id'), update: body.update,
  readiness: body.availability === undefined && body.arch === undefined ? null : {
    arch: reported(body.arch, 'text'),
    state: (['ready', 'settling', 'user_active', 'incompatible', 'unknown'] as const).includes(body.availability as RunnerAvailability) ? body.availability as RunnerAvailability : 'unknown',
    reason: reported(body.readinessReason, 'text') ?? 'Readiness reason unavailable.',
  },
})), ({ schemaVersion, receipt, ...registration }) =>
  ok({ persisted: true, schemaVersion, ...receipt, ...registration, heartbeatMs: WORKER_HEARTBEAT_MS, pollIdleMs: WORKER_POLL_IDLE_MS }));

/** `POST /runners/rotate`: the successor a runner staged, bound to the credential it presents. */
export const handleRunnerRotate = runnerOperation('rotate', objectBody(({ candidate }) => ({ candidate })), (rotation) => {
  if (rotation.rotated) return ok({ persisted: true, ...rotation });
  if (rotation.code === 'refresh_too_early') return ok({ persisted: true, rotated: false, code: rotation.code, refreshAfter: rotation.refreshAfter });
  return ok({ persisted: false, code: rotation.code === 'revoked' ? 'refused' : 'parse', reason: rotation.reason });
});

/** The active runners page with exact availability totals, for any member: read-only. Removed runners have their own view. */
export const handleListRunners = deploymentSummary('fleet', query => {
  const page = parseFleetPage(query);
  return typeof page === 'string' ? Response.json({ error: page }, { status: 400 }) : page;
});

/** One keyset page of removed runners: the view the active fleet leaves out. */
export const handleRemovedRunners = deploymentSummary('removedRunners', ({ searchParams }) => {
  const limit = Number(searchParams.get('limit') ?? 50);
  const raw = searchParams.get('cursor');
  const after = raw === null ? null : parseRemovedCursor(raw);
  if (!Number.isSafeInteger(limit) || limit < 1) return Response.json({ error: 'invalid_limit' }, { status: 400 });
  return raw !== null && after === null ? Response.json({ error: 'invalid_cursor' }, { status: 400 }) : { limit, after };
}, ({ runners, cursor }) => ok({ runners, cursor: cursor === null ? null : `${cursor.removedAt}:${cursor.id}` }));

function parseRemovedCursor(raw: string): { removedAt: number; id: string } | null {
  const split = raw.indexOf(':');
  const removedAt = Number(raw.slice(0, split));
  return split > 0 && Number.isSafeInteger(removedAt) ? { removedAt, id: raw.slice(split + 1) } : null;
}

const nothing = () => undefined;
const notFound = () => Response.json({ error: 'not_found' }, { status: 404 });
const found = <Result>(present: (result: Result) => unknown) => (result: Result | null) => result === null ? notFound() : ok(present(result));

/** Every runner sign-in surface reports an unavailable chosen key as the same actionable refusal. */
const signInRefused = (error: unknown): Response => {
  if (error instanceof RunnerSignInUnavailable) return Response.json({ error: agentSignInRefusal.key.credential_unavailable }, { status: 409 });
  throw error;
};

const approved = (result: { runnerId: string } | { refused: 'invalid_user_code' | 'approval_refused' }) =>
  'refused' in result ? deviceError(result.refused, result.refused === 'invalid_user_code' ? 404 : 409) : deviceAnswer({ approved: true, ...result });

export const handleRunnerDeviceApprove = runnerAdministration('approve', namedDevice, approved, signInRefused);
export const handleRecredentialRunner = runnerAdministration('recredential', namedDevice, approved, signInRefused);
export const handlePauseRunner = runnerAdministration('pause', nothing, found(outcome => outcome));
export const handleResumeRunner = runnerAdministration('resume', nothing, found(outcome => outcome));
export const handleRemoveRunner = runnerAdministration('remove', nothing, found(outcome => outcome));

export const handleRequestRunnerUpdate = runnerAdministration('requestUpdate', nothing, (outcome) => outcome.requested ? ok(outcome)
  : Response.json({ error: outcome.code }, { status: outcome.code === 'not_found' ? 404 : outcome.code === 'refused' ? 403 : 409 }));

export const handleRenameRunner = runnerAdministration('rename', (body: DecodedBody) => {
  const { name } = body.form === 'object' ? body.fields : {};
  return typeof name !== 'string' || !RUNNER_NAME_PATTERN.test(name) ? Response.json({ error: 'invalid_name' }, { status: 400 }) : { name };
}, found(runner => ({ runner })));

/** The agent and the sign-in a body chooses for it. */
const signInChoice = (body: DecodedBody) => {
  const { agent, choice } = body.form === 'object' ? body.fields : {};
  return typeof agent !== 'string' || !runnerCredentialChoiceAllowed(agent, choice) ? Response.json({ error: agentSignInRefusal.key.invalid_sign_in }, { status: 400 }) : { agent, choice };
};

export const handleRunnerCredentialChoice = runnerAdministration('signIn', signInChoice, found(credentialChoices => ({ credentialChoices })), signInRefused);
export const handleAgentSignIn = runnerAdministration('signInEverywhere', signInChoice,
  payers => payers === null ? Response.json({ error: agentSignInRefusal.key.conflict }, { status: 409 }) : ok(payers), signInRefused);
export const handleAgentPayers = runnerAdministration('payers', nothing, ok);
export const handleAgentWorkCheck = runnerAdministration('workCheck', nothing, ok);
