import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { parseRunnerCredentialChoices, type RunnerCredentialChoices } from '@goondocks/myco-shared/runner-fleet';
import { tryNameMemberFromLogin } from './members-admin.js';
import { AUTH_SETUP_CODES, type DeviceRefusal } from '@goondocks/myco-shared/member-protocol';
import { hasLinkedAdmin } from './identity-link.js';
import type { RelationalStore, ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { toBase64Url } from '../base64.js';
import { sha256Hex } from '../hash.js';
import { badRequest, readJsonObject, withRunnerSignInRefusal } from '../api/scope.js';
import type { Bound } from '../db/index.js';
import { enrollmentMintWrite, ENROLLMENT_IDENTITY_PATTERN } from './enrollment.js';
import { commitNamed, refused } from '../db/index.js';
import { DEVICE_DECISION_REFUSED, deviceDecisionWrites } from '../db/identity/device-decision.js';
import {
  candidateDigestKnown, machineClaimant, memberPollRow, pacePollRow, requestByUserHash, runnerPollRow, runnersNamed, startDeviceRequest as storeDeviceRequest,
  type DeviceRequestRow,
} from '../db/identity/device-requests.js';
import { joinMember, type JoinRequest } from './join.js';
import { memberWriteOutcome } from './member-write-refusal.js';
import type { Administrator } from './administration.js';
import { deploymentIdentity } from './authorization.js';
import { registerRunner, runnerOfRegistration, RUNNER_NAME_PATTERN, RUNNER_TOKEN_PATTERN } from './runners.js';

export const DEVICE_TTL_MS = 10 * 60 * 1000;
const DEVICE_POLL_SECONDS = 5;
const DEVICE_SLOW_DOWN_SECONDS = 5;
const DEVICE_PENDING_PER_SOURCE = 5;
const DEVICE_STARTS_PER_MINUTE = 10;
const DEVICE_START_WINDOW_MS = 60_000;
const USER_ALPHABET = 'BCDFGHJKLMNPQRSTVWXYZ23456789';
const USER_CODE_LENGTH = 8;
const MAX_METADATA_LENGTH = 128;

type DeviceRow = DeviceRequestRow;

/**
 * A device request a store carries into another instance — a member sign-in or a runner registration — admits no
 * decision there: an undecided one expires at the instant it arrives. Portable restore applies it to each carried row,
 * and recovery applies it to the recovered store as a whole.
 */
export function expireCarriedDeviceRequest(row: Record<string, unknown>, now: number): Record<string, unknown> {
  return row.decision === null && typeof row.expires_at === 'number' && row.expires_at > now ? { ...row, expires_at: now } : row;
}

export const deviceError = (error: DeviceRefusal, status = 400, interval?: number): Response =>
  Response.json({ error, ...(interval === undefined ? {} : { interval }) }, { status });

/** Why a request cannot be started, shown, decided or redeemed, in the code its page or its machine knows, and how long to wait where waiting helps. */
interface DeviceRefused { refused: DeviceRefusal; status?: number; interval?: number }
export const deviceAnswer = (result: object | DeviceRefused): Response =>
  'refused' in result ? deviceError(result.refused, result.status, result.interval) : Response.json(result);

/** A machine asking to become a member's, before anyone has answered for it. */
export interface EnrollingMachine {
  db: RelationalStore;
  now: number;
  /** Source identity established by the serving entry, never a caller-supplied body or header. */
  source: string;
  /** The request's own origin, where the approval page is. */
  origin: string;
}

function newUserCode(): string {
  let code = '';
  const ceiling = Math.floor(256 / USER_ALPHABET.length) * USER_ALPHABET.length;
  while (code.length < USER_CODE_LENGTH) {
    const byte = crypto.getRandomValues(new Uint8Array(1))[0]!;
    if (byte < ceiling) code += USER_ALPHABET[byte % USER_ALPHABET.length];
  }
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

export function metadata(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_METADATA_LENGTH && !/[\p{C}\p{Zl}\p{Zp}]/u.test(value);
}

/**
 * Starts a runner registration: a device request of the runner subject, carrying the runner's name and the digest of
 * the bearer its client generated. The approval binds that digest; the bearer itself never reaches this store.
 */
export async function handleRunnerDeviceStart(env: ServerEnv, request: Request, now: number, source: string): Promise<Response> {
  const body = await readJsonObject(request);
  if (body === null || Object.keys(body).some(k => !['name', 'machineId', 'machineName', 'os', 'candidate', 'replace', 'runnerId', 'credentialChoices'].includes(k))
    || (body.replace !== undefined && typeof body.replace !== 'boolean')
    || (body.runnerId !== undefined && (body.replace !== true || typeof body.runnerId !== 'string' || !ENROLLMENT_IDENTITY_PATTERN.test(body.runnerId)))
    || typeof body.name !== 'string' || !RUNNER_NAME_PATTERN.test(body.name)
    || typeof body.machineId !== 'string' || !ENROLLMENT_IDENTITY_PATTERN.test(body.machineId) || !metadata(body.machineName) || !metadata(body.os)
    || typeof body.candidate !== 'string' || !RUNNER_TOKEN_PATTERN.test(body.candidate)) {
    return badRequest('name, machineId, machineName, os and candidate are required');
  }
  let credentialChoices: RunnerCredentialChoices;
  try { credentialChoices = parseRunnerCredentialChoices(JSON.stringify(body.credentialChoices === undefined ? {} : body.credentialChoices)); }
  catch { return badRequest('choose this machine or a stored key for each named agent'); }
  const targets = body.replace === true ? await runnersNamed(env.db, body.name, body.runnerId) : [];
  if (body.replace === true && targets.length !== 1) return deviceError(targets.length === 0 ? 'runner_not_found' : 'runner_name_ambiguous', 409);
  const candidateHash = await sha256Hex(body.candidate);
  if (await candidateDigestKnown(env.db, candidateHash)) return badRequest('stage a fresh candidate');
  return deviceAnswer(await startDeviceRequest({ db: env.db, now, source, origin: new URL(request.url).origin },
    { machineId: body.machineId, machineName: body.machineName, os: body.os, runner: { name: body.name, candidateHash, credentialChoices, replacingId: targets[0] ?? null } }));
}

interface DeviceMachine { machineId: string; machineName: string; os: string }

/** One device request of either subject, admitted under the shared per-source bounds. It stores only digests of its codes. */
async function startDeviceRequest({ db, now, source, origin }: EnrollingMachine,
  device: DeviceMachine & { runner: { name: string; candidateHash: string; credentialChoices: RunnerCredentialChoices; replacingId: string | null } | null }) {
  if (!await hasLinkedAdmin(db)) return { refused: AUTH_SETUP_CODES.noOwner, status: 409 } satisfies DeviceRefused;
  const kind = device.runner === null ? MYCO_TOKENS.device : MYCO_TOKENS.registration;
  const deviceCode = kind.format(toBase64Url(crypto.getRandomValues(new Uint8Array(kind.bytes))));
  const userCode = newUserCode();
  const id = `en_device_${crypto.randomUUID()}`;
  const inserted = await storeDeviceRequest(db, {
    id, deviceHash: await sha256Hex(kind.digestInput(deviceCode)), userHash: await sha256Hex(userCode.replace('-', '')),
    machineId: device.machineId, machineName: device.machineName, os: device.os, source, now, expiresAt: now + DEVICE_TTL_MS, intervalSeconds: DEVICE_POLL_SECONDS,
    runner: device.runner === null ? null : { name: device.runner.name, candidateHash: device.runner.candidateHash, replacingId: device.runner.replacingId, credentialChoices: JSON.stringify(device.runner.credentialChoices) },
    limits: { pending: DEVICE_PENDING_PER_SOURCE, perWindow: DEVICE_STARTS_PER_MINUTE, windowStart: now - DEVICE_START_WINDOW_MS },
  });
  if (!inserted) return { refused: 'slow_down', status: 429, interval: DEVICE_START_WINDOW_MS / 1000 } satisfies DeviceRefused;
  const verificationUri = `${origin}/device`;
  return { device_code: deviceCode, user_code: userCode, verification_uri: verificationUri, verification_uri_complete: `${verificationUri}?code=${encodeURIComponent(userCode)}`,
    expires_in: DEVICE_TTL_MS / 1000, interval: DEVICE_POLL_SECONDS };
}

/** Polling cadence is advanced atomically, including each persistent RFC 8628 five-second slowdown. A runner request is never redeemed here. */
async function pollDevice({ db, now }: EnrollingMachine, { deviceCode }: { deviceCode: string }) {
  if (!MYCO_TOKENS.device.pattern.test(deviceCode)) return { refused: 'invalid_grant' } satisfies DeviceRefused;
  const hash = await sha256Hex(MYCO_TOKENS.device.digestInput(deviceCode));
  const row = await memberPollRow(db, hash);
  if (row === null || row.used_at !== null) return { refused: 'invalid_grant' } satisfies DeviceRefused;
  const paced = await pacePoll(db, row, hash, now);
  if (paced !== null) return paced;
  const answer = await joinMember({ db, now }, {
    key: deviceCode, machineId: row.machine_id, runtimeLabel: row.machine_name.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 64), runtimeKind: 'persistent',
  }, 'device');
  return answer.joined ? answer : { refused: answer.code === 'identity_claimed' ? 'identity_claimed' : 'invalid_grant' } satisfies DeviceRefused;
}

/** What a machine does to become a member's: ask, wait for a person's answer, or spend the invitation it was handed. */
export const enrollmentOperations = {
  startDevice: (machine: EnrollingMachine, device: DeviceMachine) => startDeviceRequest(machine, { ...device, runner: null }),
  pollDevice,
  join: (machine: EnrollingMachine, invitation: JoinRequest) => joinMember(machine, invitation),
};

/**
 * A runner registration's poll. The approval already committed the runner and bound its candidate, so an approved
 * request answers the runner it created, as often as it is asked, and mints nothing. A member request is never
 * answered here.
 */
export async function handleRunnerDevicePoll(env: ServerEnv, request: Request, now: number): Promise<Response> {
  const body = await readJsonObject(request);
  if (body === null || Object.keys(body).some(k => k !== 'device_code') || typeof body.device_code !== 'string') return deviceError('invalid_request');
  if (!MYCO_TOKENS.registration.pattern.test(body.device_code)) return deviceError('invalid_grant');
  const hash = await sha256Hex(MYCO_TOKENS.registration.digestInput(body.device_code));
  const row = await runnerPollRow(env.db, hash);
  if (row === null) return deviceError('invalid_grant');
  const paced = await pacePoll(env.db, row, hash, now);
  if (paced !== null) return deviceAnswer(paced);
  const runner = await runnerOfRegistration(env.db, row.id);
  if (runner === null) return deviceError('invalid_grant');
  return Response.json({ registered: true, runnerId: runner.id, name: runner.name, deploymentId: await deploymentIdentity(env.db) });
}

/** The poll's answer while the request is not yet redeemable, or null once it is approved. */
async function pacePoll(db: RelationalStore, row: DeviceRow, hash: string, now: number): Promise<DeviceRefused | null> {
  if (row.expires_at <= now) return { refused: 'expired_token' };
  if (row.decision === 'denied') return { refused: 'access_denied' };
  const pacing = await pacePollRow(db, hash, now, DEVICE_SLOW_DOWN_SECONDS);
  if (pacing === null) return { refused: 'expired_token' };
  if (pacing.slowed === 1) return { refused: 'slow_down', interval: pacing.interval_seconds };
  if (row.decision !== 'approved') return { refused: 'authorization_pending' };
  return null;
}

/** The normalised code a body names, or why it names none. It is digested before anything is looked up. */
export function deviceUserCode(body: Record<string, unknown> | null): string | Response {
  if (body === null || Object.keys(body).some(k => k !== 'user_code') || typeof body.user_code !== 'string') return badRequest('user_code required');
  const code = body.user_code.trim().toUpperCase().replace('-', '');
  return code.length !== USER_CODE_LENGTH || [...code].some(c => !USER_ALPHABET.includes(c)) ? deviceError('invalid_user_code', 404) : code;
}
const requestOf = async (db: RelationalStore, code: string): Promise<DeviceRow | null> => requestByUserHash(db, await sha256Hex(code));

export async function requestByUserCode(env: ServerEnv, request: Request): Promise<DeviceRow | Response> {
  const code = deviceUserCode(await readJsonObject(request));
  return code instanceof Response ? code : await requestOf(env.db, code) ?? deviceError('invalid_user_code', 404);
}

type DeviceAsk = { userCode: string };
const UNKNOWN_CODE: DeviceRefused = { refused: 'invalid_user_code', status: 404 };

/** The dashboard sees requesting metadata and the request's subject — a membership or a runner and its name — never a device secret or digest. */
export async function previewDevice({ env, memberId, role, now, visitor }: Administrator, { userCode }: DeviceAsk) {
  const row = await requestOf(env.db, userCode);
  if (row === null) return UNKNOWN_CODE;
  if (row.expires_at <= now) return { refused: 'expired_token' } satisfies DeviceRefused;
  if (row.decision !== null) return { refused: 'request_finished', status: 409 } satisfies DeviceRefused;
  const shared = { machineName: row.machine_name, os: row.os, ip: row.source_ip, approverIp: visitor().source,
    ageSeconds: Math.max(0, Math.floor((now - row.created_at) / 1000)), expiresAt: row.expires_at };
  if (row.subject === 'runner') return { ...shared, subject: 'runner', runnerName: row.runner_name, replacingRunnerId: row.replacing_runner_id, ...(role === 'admin' ? { credentialChoices: parseRunnerCredentialChoices(row.runner_credential_choices) } : {}), scope: 'runner' };
  return { ...shared, subject: 'member', alreadyYours: await machineClaimant(env.db, row.machine_id) === memberId, scope: 'membership' };
}

/**
 * A decision and its immutable audit receipt commit together; a pending request admits exactly one decision. One lost
 * to another decision, or to the member's own standing changing first, records nothing and answers false.
 */
async function decideDevice({ env, memberId, now }: Administrator, row: DeviceRow, decision: 'approved' | 'denied', enrollment?: Bound<{ id: string }>): Promise<boolean> {
  const writes = deviceDecisionWrites({ id: row.id, now, decision, actor: memberId, sourceHash: await sha256Hex(row.source_ip) });
  try {
    return (await memberWriteOutcome<unknown>(() => enrollment === undefined ? commitNamed(env.db, writes)
      : commitNamed(env.db, { admitted: writes.admitted, enrollment, minted: writes.minted!, decided: writes.decided, audit: writes.audit }))).admitted;
  } catch (error) {
    if (refused(error, DEVICE_DECISION_REFUSED)) return false;
    throw error;
  }
}

/** Approval records the approving member and enrolls only that same member, at the role the decision read. */
export async function approveDevice(actor: Administrator, { userCode }: DeviceAsk) {
  const { env, memberId, role, now, visitor } = actor;
  const row = await requestOf(env.db, userCode);
  if (row === null) return UNKNOWN_CODE;
  const { sub, login } = visitor();
  await tryNameMemberFromLogin(env.db, memberId, sub, login, env.platform.classifyError);
  const mint = enrollmentMintWrite(now, row.expires_at - now, { kind: 'member', memberId }, row.device_hash, row.id, { role, memberId });
  return await decideDevice(actor, row, 'approved', mint.write) ? { approved: true } : { refused: 'approval_refused', status: 409 } satisfies DeviceRefused;
}

/** A decision is single-use and attributed; an expired request receives no decision. */
export async function denyDevice(actor: Administrator, { userCode }: DeviceAsk) {
  const row = await requestOf(actor.env.db, userCode);
  if (row === null) return UNKNOWN_CODE;
  return await decideDevice(actor, row, 'denied') ? { denied: true } : { refused: 'request_finished', status: 409 } satisfies DeviceRefused;
}

/**
 * An owner or administrator registers the runner a pending runner request names: the runner and its first credential,
 * bound to the candidate digest the request carries, commit with the decision while the approver's standing holds.
 * A member request is never approved here.
 */
export const handleRunnerDeviceApprove = withRunnerSignInRefusal(async (env: ServerEnv, ctx: OwnerContext): Promise<Response> => {
  const row = await requestByUserCode(env, ctx.request);
  if (row instanceof Response) return row;
  const registered = await registerRunner(env.db, ctx.member.id, row.id, await sha256Hex(row.source_ip), ctx.now, row.replacing_runner_id ?? undefined, env.wrappingKey);
  if (registered === null) return deviceError('approval_refused', 409);
  return Response.json({ approved: true, runnerId: registered.runnerId });
});
