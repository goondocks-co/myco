import * as z from 'zod/mini';
import { type Decoded, unknownValue, wordSchema } from './contract.js';
import { RELEASE_CHANNELS } from './member-protocol.js';
import { compareReleaseKeys, compareReleaseVersions, isDevelopmentVersion, releaseKey, RELEASE_POLICY } from './release-policy.mjs';

export const REQUEST_SCHEMA = 909;
export const SERVER_UPDATE_PROTOCOL = 1;
export const SERVER_UPDATE_STATES = ['pending', 'accepted', 'cancelled', 'settled'] as const;
export const SERVER_UPDATE_RESULTS = ['updated', 'no_update', 'refused', 'failed', 'recovery_needed', 'abandoned'] as const;
export const SERVER_UPDATE_STEPS = {
  manual_update: 'Update this server with myco server update on its machine.',
  invalid_release: 'Choose a published release.',
  older_release: 'Choose the serving release or a newer one.',
  wrong_channel: 'Choose a release on the server’s channel.',
  invalid_serving_release: 'Check the serving release on the operator machine.',
  unsupported_protocol: 'Update the operator machine.',
  unavailable: 'Check that the release is published for this machine.',
  login_required: "Renew this machine's login and try again.",
  missing_permission: 'Check the operator account and its deployment permissions.',
  verification_failed: 'Verify the release and its checksums on the operator machine.',
  update_failed: 'Check the update on the operator machine before trying again.',
  recovery_required: 'Check the recovery instructions on the operator machine.',
  abandoned: 'Confirm the serving version on the operator machine before requesting another update.',
} as const;
export type UpdateReason = keyof typeof SERVER_UPDATE_STEPS;
export interface ServerUpdateHint { serverUpdatePending?: true }
export type ServerChannel = typeof RELEASE_CHANNELS[number];
export const servingRelease = (version: string) => isDevelopmentVersion(version) ? 'source' : version;

export function serverChannel(serving: string, configured: ServerChannel | null): ServerChannel {
  if (configured !== null) return configured;
  const phase = releaseKey(serving)?.phase;
  return RELEASE_CHANNELS.find(channel => channel === phase) ?? 'stable';
}

const published = (release: string) => {
  const parsed = releaseKey(release);
  return parsed && parsed.key[0]! >= RELEASE_POLICY.minimumMajor ? parsed : null;
};

/** Only an explicit request can select the serving release itself. */
export function updateEligibility(release: string, serving: string, channel: ServerChannel) {
  const parsed = published(release);
  if (!parsed) return 'invalid_release';
  const phases: readonly string[] = RELEASE_POLICY.channels[channel];
  if (!phases.includes(parsed.phase)) return 'wrong_channel';
  if (servingRelease(serving) === 'source') return 'newer';
  const current = releaseKey(serving);
  if (!current) return 'invalid_serving_release';
  const order = compareReleaseKeys(parsed, current);
  return order < 0 ? 'older_release' : order === 0 ? 'equal' : 'newer';
}
export type UpdateConflict = {
  error: 'update_conflict';
  nextStep?: string;
  cause: 'manual_update' | Exclude<ReturnType<typeof updateEligibility>, 'equal' | 'newer'> | 'no_operator' | 'request_open' |
    'serving_mismatch' | 'not_pending' | 'observation_changed';
  serving: string; requested: string; channel: ServerChannel;
};

const text = z.string();
const releaseName = text.check(z.refine(value => published(value) !== null));
export const servingName = text.check(z.maxLength(128), z.refine(value => servingRelease(value) === 'source' || releaseKey(value) !== null));
const time = z.number();
const optionalTime = z.nullable(time);
const detail = z.nullable(text);
export const requestUpdate = z.strictObject({ release: text, channel: z.enum(RELEASE_CHANNELS) });
export const cancelUpdate = z.strictObject({ id: z.string().check(z.minLength(1)) });
export const updateReceipt = z.strictObject({ id: text });
export type UpdateTarget = Decoded<typeof requestUpdate>;

function updateAnswer<Other extends z.ZodMiniType = never>(other?: Other) {
  const object = other ? z.object : z.strictObject;
  const word = wordSchema(other);
  const request = object({
    id: text, protocol: time, release: releaseName, channel: word(RELEASE_CHANNELS), requestedAt: time,
    requestedBy: detail, policyRevision: optionalTime, state: word(SERVER_UPDATE_STATES),
    acceptedAt: optionalTime, cancelledAt: optionalTime, cancelledBy: detail,
    result: z.nullable(word(SERVER_UPDATE_RESULTS)), reason: z.nullable(word(Object.keys(SERVER_UPDATE_STEPS) as UpdateReason[])),
    nextStep: z.nullable(word(Object.values(SERVER_UPDATE_STEPS))), reportedAt: optionalTime,
  });
  return object({
    manualUpdate: z.optional(text), release: servingName, channel: word(RELEASE_CHANNELS), automatic: z.boolean(), policyRevision: time,
    newestRelease: z.nullable(releaseName), lastRequest: z.nullable(request),
    operator: z.nullable(object({ machineId: text, memberId: text, boundAt: time, lastSeenAt: optionalTime, memberRelease: z.nullable(servingName) })),
  });
}
export const serverUpdateContract = { options: z.object({}), answer: updateAnswer(), receive: updateAnswer(unknownValue) };
export type ServerUpdateState = Decoded<typeof serverUpdateContract.answer>;
export type ServerUpdateRequest = NonNullable<ServerUpdateState['lastRequest']> & {
  attempt: string | null; predecessor: string | null;
};

export interface OperatorBinding {
  machineId: string;
  memberId: string;
  fingerprint: string;
  servingVersion: string;
  servingRelease: string;
}
export type Identity = Pick<OperatorBinding, 'fingerprint' | 'servingVersion' | 'servingRelease'> & { generation: string };
export type Observation = Identity & { configuredChannel: ServerChannel | null; newestRelease: string | null };
export type UpdateAttempt = Identity & { id: string; attempt: string };
export type UpdateResult = { result: 'updated'; successor: string } | { result: 'no_update' }
  | { result: 'refused' | 'failed' | 'recovery_needed' | 'abandoned'; reason: UpdateReason };

type Value = string | number | null;
export interface OperatorSql { sql: string; values: readonly Value[] }

/** Native callers bind the values directly. The hosted command takes a single literal statement. */
export function renderOperatorSql({ sql, values }: OperatorSql): string {
  return sql.replace(/\?(\d+)/g, (_, slot: string) => {
    const value = values[Number(slot) - 1];
    if (value === null) return 'NULL';
    if (typeof value === 'number' && Number.isSafeInteger(value)) return String(value);
    if (typeof value !== 'string' || value.includes('\0')) throw new Error('Invalid operator SQL value');
    return `'${value.replaceAll("'", "''")}'`;
  });
}

/** One row when the live database records update requests, none before it does. */
export function requestTablesSql(): OperatorSql {
  return { sql: operatorStatements.tables, values: [] };
}

/** One snapshot includes the policy even before a machine binds, and any open admission during recovery. */
export function operatorSnapshotSql(): OperatorSql {
  return {
    sql: operatorStatements.snapshot,
    values: [],
  };
}

export function bindOperatorSql(binding: OperatorBinding, now: number, prior: Identity | null = null): OperatorSql {
  if (!servingName.safeParse(binding.servingRelease).success) throw new Error('Invalid serving release');
  const values = [binding.machineId, binding.memberId, now, binding.fingerprint, binding.servingVersion, binding.servingRelease];
  if (prior) return {
    sql: operatorStatements.rebind,
    values: [...identity(prior), ...values],
  };
  return {
    sql: operatorStatements.bind,
    values,
  };
}

const unaccepted = "NOT EXISTS (SELECT 1 FROM server_update_requests WHERE state='accepted')";
const identity = (held: Identity) => [held.fingerprint, held.servingVersion, held.servingRelease, held.generation] as const;
const observed = (held: Observation) => [...identity(held), held.configuredChannel, held.newestRelease] as const;
const operator = 'server_operator.fingerprint=?1 AND server_operator.serving_version=?2 AND server_operator.serving_release=?3 AND server_operator.generation=?4';
const policy = '?5 IS (SELECT p.channel FROM server_update_policy p)';
const discovery = `${operator} AND ${policy} AND server_operator.newest_release IS ?6`;
const automatic = '(SELECT p.automatic FROM server_update_policy p)';
const revision = '(SELECT p.revision FROM server_update_policy p)';
const unfenced = "NOT EXISTS (SELECT 1 FROM schema_meta WHERE key='maintenance_claim')";
// The unique index owns exclusivity. A competing insert returns no receipt instead of a constraint error.
const idle = "NOT EXISTS (SELECT 1 FROM server_update_requests WHERE state='pending' OR state='accepted')";
const insert = 'INSERT INTO server_update_requests(id,protocol,release,channel,requested_at,requested_by,policy_revision,state)';

export const personRequestSql = `${insert}
  SELECT ?6,${SERVER_UPDATE_PROTOCOL},?7,?8,?9,?10,${revision},'pending' FROM server_operator
  WHERE ${operator} AND ${policy} AND ${idle} RETURNING id`;

export function personRequest(held: Observation, target: UpdateTarget, id: string, now: number, actor: string) {
  return {
    sql: personRequestSql,
    values: [...identity(held), held.configuredChannel, id, target.release, target.channel, now, actor] as const,
  } satisfies OperatorSql;
}

export function observeReleaseSql(held: Observation, release: string, now: number): OperatorSql | null {
  const channel = serverChannel(held.servingRelease, held.configuredChannel);
  const eligibility = updateEligibility(release, held.servingRelease, channel);
  if (eligibility !== 'newer' && eligibility !== 'equal') return null;
  if (held.newestRelease && updateEligibility(held.newestRelease, held.servingRelease, channel) === 'newer'
    && compareReleaseVersions(release, held.newestRelease) < 0) return null;
  return {
    sql: operatorStatements.observe, values: [...observed(held), release, now],
  };
}

export function automaticRequestSql(held: Observation, id: string, now: number): OperatorSql | null {
  const channel = serverChannel(held.servingRelease, held.configuredChannel);
  // Only a person replaces a source build.
  if (held.servingRelease === 'source' || !held.newestRelease ||
    updateEligibility(held.newestRelease, held.servingRelease, channel) !== 'newer') return null;
  return {
    sql: operatorStatements.automatic,
    values: [...observed(held), id, channel, now],
  };
}

const pending = "id=?6 AND state='pending'";
// The settings batch cancels pending automatic requests on disable or channel change. The revision limits retries for both request origins.
export function acceptServerUpdateSql(held: UpdateAttempt & UpdateTarget & Pick<Observation, 'configuredChannel'>, now: number): OperatorSql | null {
  const channel = serverChannel(held.servingRelease, held.configuredChannel);
  const eligibility = updateEligibility(held.release, held.servingRelease, channel);
  if (channel !== held.channel || (eligibility !== 'newer' && eligibility !== 'equal')) return null;
  return {
    sql: operatorStatements.accept,
    values: [...identity(held), held.configuredChannel, held.id, held.attempt, now, held.release, held.channel],
  };
}

function explanation(reason: UpdateReason) {
  if (typeof reason !== 'string' || !Object.hasOwn(SERVER_UPDATE_STEPS, reason)) throw new Error('Invalid operator reason');
  return [reason, SERVER_UPDATE_STEPS[reason]] as const;
}

/** An operator can decline an ineligible request before taking ownership, even during maintenance. */
export function refuseServerUpdateSql(held: UpdateAttempt, reason: UpdateReason, now: number): OperatorSql {
  return {
    sql: operatorStatements.refuse,
    values: [...identity(held), held.attempt, held.id, now, ...explanation(reason)],
  };
}

export function advanceServerUpdateSql(held: UpdateAttempt & UpdateTarget & Pick<Observation, 'configuredChannel'>, release: string): OperatorSql | null {
  if (updateEligibility(release, held.release, held.channel) !== 'newer') return null;
  return {
    sql: operatorStatements.advance,
    values: [...identity(held), held.configuredChannel, held.id, held.attempt, held.release, held.channel, release],
  };
}

/** Recovery keeps the attempt exclusive until its owner settles or explicitly abandons it. */
export function reportServerUpdateSql(held: Pick<UpdateAttempt, 'id' | 'attempt' | 'generation'> & Pick<UpdateTarget, 'release'>, outcome: UpdateResult, now: number): OperatorSql {
  const success = outcome.result === 'updated' || outcome.result === 'no_update';
  return {
    sql: operatorStatements.report,
    values: [held.id, held.attempt, outcome.result, ...(!success ? explanation(outcome.reason) : [null, null]),
      now, outcome.result === 'updated' ? outcome.successor : null, held.generation, held.release],
  };
}

/** Only the bound machine may repair its observation of traffic outside an accepted request. */
export function reconcileServingSql(held: Identity, live: Pick<Identity, 'servingVersion' | 'servingRelease'>): OperatorSql {
  if (!live.servingVersion || !servingName.safeParse(live.servingRelease).success) throw new Error('Invalid serving identity');
  return {
    sql: operatorStatements.reconcile,
    values: [...identity(held), live.servingVersion, live.servingRelease],
  };
}

export const operatorStatements = {
  request: personRequestSql,
  tables: "SELECT name FROM sqlite_master WHERE type='table' AND name='server_operator'",
  snapshot: `SELECT o.machine_id machineId,o.member_id memberId,o.generation,o.fingerprint,
      o.serving_version servingVersion,o.serving_release servingRelease,o.newest_release newestRelease,
      p.channel configuredChannel,p.revision,p.automatic,r.id,r.protocol,r.state,r.attempt,r.release,r.channel,r.predecessor
      FROM server_update_policy p LEFT JOIN server_operator o ON o.id=1
      LEFT JOIN server_update_requests r ON r.state='pending' OR r.state='accepted'`,
  rebind: `UPDATE server_operator SET machine_id=?5,member_id=?6,bound_at=?7,fingerprint=?8,
      serving_version=?9,serving_release=?10,generation=lower(hex(randomblob(16)))
      WHERE ${operator} AND ${unfenced} AND ${unaccepted} RETURNING id,generation`,
  bind: `INSERT INTO server_operator (id,machine_id,member_id,bound_at,fingerprint,serving_version,serving_release,generation)
      SELECT 1,?1,?2,?3,?4,?5,?6,lower(hex(randomblob(16))) WHERE ${unfenced} AND ${unaccepted}
      ON CONFLICT(id) DO NOTHING RETURNING id,generation`,
  observe: `UPDATE server_operator SET newest_release=?7,last_seen_at=max(coalesce(last_seen_at,0),?8)
      WHERE ${discovery} RETURNING id`,
  automatic: `${insert}
      SELECT ?7,${SERVER_UPDATE_PROTOCOL},?6,?8,?9,NULL,${revision},'pending' FROM server_operator
      WHERE ${discovery} AND ${automatic} AND ${idle}
      AND NOT coalesce((SELECT r.policy_revision=${revision} AND r.state='settled'
        FROM server_update_requests r WHERE r.release=?6 ORDER BY r.rowid DESC LIMIT 1),0) RETURNING id`,
  accept: `UPDATE server_update_requests SET state='accepted',attempt=?7,predecessor=?2,accepted_at=?8
      WHERE ${pending} AND protocol=${SERVER_UPDATE_PROTOCOL} AND server_update_requests.release=?9 AND server_update_requests.channel=?10
      AND ${unfenced} AND EXISTS (SELECT 1 FROM server_operator WHERE ${operator} AND ${policy})
      AND (requested_by IS NOT NULL OR ${automatic}) RETURNING id`,
  refuse: `UPDATE server_update_requests SET state='settled',attempt=?5,predecessor=?2,reported_at=?7,
        result='refused',reason=?8,next_step=?9
      WHERE ${pending} AND EXISTS (SELECT 1 FROM server_operator WHERE ${operator}) RETURNING id`,
  advance: `UPDATE server_update_requests SET release=?10
      WHERE id=?6 AND state='accepted' AND attempt=?7 AND predecessor=?2 AND release=?8 AND channel=?9
      AND protocol=${SERVER_UPDATE_PROTOCOL} AND EXISTS (SELECT 1 FROM server_operator WHERE ${operator} AND ${policy})
      AND EXISTS (SELECT 1 FROM schema_meta WHERE key='maintenance_claim' AND json_extract(value,'$.owner')=?7 AND json_extract(value,'$.operation')='update')
      RETURNING id`,
  report: `UPDATE server_update_requests SET result=?3,reason=?4,next_step=?5,reported_at=?6,
        state=CASE WHEN ?3='recovery_needed' THEN 'accepted' ELSE 'settled' END, successor=?7
      WHERE id=?1 AND state='accepted' AND attempt=?2 AND release=?9 AND (?3<>'updated' OR length(?7)>0)
        AND EXISTS (SELECT 1 FROM server_operator WHERE generation=?8)
        AND (?3 NOT IN ('updated','no_update','abandoned') OR ${unfenced})
        AND (?3<>'no_update' OR release=(SELECT serving_release FROM server_operator))
        AND (result IS NOT 'recovery_needed' OR ?3<>'recovery_needed') RETURNING id`,
  reconcile: `UPDATE server_operator SET serving_version=?5,serving_release=?6,newest_release=NULL
      WHERE ${operator} AND ${unaccepted}
      RETURNING id`,
} as const;
