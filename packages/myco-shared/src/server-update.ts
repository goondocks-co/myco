import * as z from 'zod/mini';
import { type Decoded, unknownValue, wordSchema } from './contract.js';
import { RELEASE_CHANNELS } from './member-protocol.js';
import { compareReleaseKeys, releaseKey, RELEASE_POLICY } from './release-policy.mjs';
import { SERVER_UPDATE_RESULTS, SERVER_UPDATE_STATES, SERVER_UPDATE_STEP_WORDS, SERVER_UPDATE_STEPS, SERVER_TARGETS, servingRelease, type UpdateReason } from './server-update-words.js';
export * from './server-update-words.js';

export const REQUEST_SCHEMA = 909;
export const SERVER_UPDATE_PROTOCOL = 1;
/** What the server's own machine is told at its contacts: that an update waits for it, or that someone asked it to look for a new release. */
export interface ServerUpdateHint { serverUpdatePending?: true; serverLookAsked?: true }
export type ServerChannel = typeof RELEASE_CHANNELS[number];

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
export const lookReceipt = z.strictObject({ askedAt: time });
export type UpdateTarget = Decoded<typeof requestUpdate>;

function updateAnswer<Other extends z.ZodMiniType = never>(other?: Other) {
  const object = other ? z.object : z.strictObject;
  const word = wordSchema(other);
  const request = object({
    id: text, protocol: time, release: releaseName, channel: word(RELEASE_CHANNELS), requestedAt: time,
    requestedBy: detail, policyRevision: optionalTime, state: word(SERVER_UPDATE_STATES),
    acceptedAt: optionalTime, cancelledAt: optionalTime, cancelledBy: detail,
    result: z.nullable(word(SERVER_UPDATE_RESULTS)), reason: z.nullable(word(Object.keys(SERVER_UPDATE_STEPS) as UpdateReason[])),
    nextStep: z.nullable(word(SERVER_UPDATE_STEP_WORDS)), reportedAt: optionalTime,
  });
  return object({
    manualUpdate: z.optional(text), target: z.nullable(word(SERVER_TARGETS)), release: servingName, channel: word(RELEASE_CHANNELS), automatic: z.boolean(), policyRevision: time,
    newestRelease: z.nullable(releaseName), lastRequest: z.nullable(request),
    /** When the operator's machine last looked for a release, on which channel, and the newest it found there. A server of an earlier release does not say. */
    lastLook: z.optional(z.nullable(object({ at: time, channel: word(RELEASE_CHANNELS), release: z.nullable(releaseName) }))),
    /** Since when a look that was asked for waits for that machine. */
    lookAskedAt: z.optional(optionalTime),
    /** Jobs machines hold now, which an update that holds writes stops. A server of an earlier release does not say. */
    runningJobs: z.optional(time),
    operator: z.nullable(object({ machineId: text, memberId: text, boundAt: time, lastSeenAt: optionalTime, memberRelease: z.nullable(servingName),
      /** Whether that machine carries out what is asked here by itself; null while it has not said. A server of an earlier release does not say. */
      picksUp: z.optional(z.nullable(z.boolean())) })),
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

/** How an attempt ended; no row while it is still open. */
export const attemptResultSql = (attempt: string): OperatorSql => ({ sql: operatorStatements.ended, values: [attempt] });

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

/** What a look that was answered found takes the place of what was known: a release that is no longer out is offered to no one. */
export function observeReleaseSql(held: Observation, release: string | null, now: number): OperatorSql {
  const eligibility = release === null ? null : updateEligibility(release, held.servingRelease, serverChannel(held.servingRelease, held.configuredChannel));
  return {
    sql: operatorStatements.observe, values: [...observed(held), eligibility === 'newer' || eligibility === 'equal' ? release : null, now],
  };
}

/** What a look found on the server's channel, null where it holds no release. It answers the look that was asked for, unless the channel moved meanwhile. */
/** What a look found, and whether the machine that looked carries out requests by itself. */
export function recordLookSql(held: Observation & { lookAskedAt: number | null }, release: string | null, now: number, picksUp: boolean): OperatorSql {
  return {
    sql: operatorStatements.look,
    values: [...identity(held), held.configuredChannel, now, serverChannel(held.servingRelease, held.configuredChannel), release, held.lookAskedAt, picksUp ? 1 : 0],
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

const LOOK_ASKED = 'server.look_asked';
const LOOK = 'server.look';
const askedLook = `(SELECT value FROM schema_meta WHERE key='${LOOK_ASKED}')`;
const answeredLook = `(SELECT json_extract(value,'$.asked') FROM schema_meta WHERE key='${LOOK}')`;
/** The instant of the ask no look has answered yet, or null. Asking while one waits is the same ask. */
export const waitingLookSql = `(SELECT CAST(value AS INTEGER) FROM schema_meta WHERE key='${LOOK_ASKED}' AND value IS NOT ${answeredLook})`;
/** The last look of the machine bound under `generation`, as JSON, or null. */
export const lastLookSql = (generation: string): string =>
  `(SELECT value FROM schema_meta WHERE key='${LOOK}' AND json_extract(value,'$.generation')=${generation})`;
const ask = `INSERT INTO schema_meta(key,value) SELECT '${LOOK_ASKED}',CAST(CAST(?1 AS INTEGER) AS TEXT) FROM server_operator WHERE id=1`;
export const askLookSql = `${ask}
  ON CONFLICT(key) DO UPDATE SET value=CASE WHEN schema_meta.value IS ${answeredLook} THEN excluded.value ELSE schema_meta.value END
  RETURNING CAST(value AS INTEGER) askedAt`;
/** Another channel has other releases, so an ask already waiting starts over. It runs before the channel is written. */
export const askChannelLookSql = `${ask} AND ?2 IS NOT (SELECT p.channel FROM server_update_policy p)
  ON CONFLICT(key) DO UPDATE SET value=excluded.value`;

/** Marks a request that a person cancelled. A change of channel or machine cancels one too, and leaves no mark. */
export const NOT_NOW = 'not_now';
/** How long a release a person cancelled stays unasked for: the machine looks several times an hour, and "not now" outlasts that. */
const NOT_NOW_MS = 24 * 60 * 60_000;

export const operatorStatements = {
  request: personRequestSql,
  tables: "SELECT name FROM sqlite_master WHERE type='table' AND name='server_operator'",
  snapshot: `SELECT o.machine_id machineId,o.member_id memberId,o.generation,o.fingerprint,
      o.serving_version servingVersion,o.serving_release servingRelease,o.newest_release newestRelease,
      p.channel configuredChannel,p.revision,p.automatic,r.id,r.protocol,r.state,r.attempt,r.release,r.channel,r.predecessor,r.requested_by requestedBy,
      ${waitingLookSql} lookAskedAt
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
  // It answers the ask that waited when the releases were read, never one made since.
  look: `INSERT INTO schema_meta(key,value)
      SELECT '${LOOK}',json_object('generation',?4,'at',?6,'channel',?7,'release',?8,'picksUp',?10,
        'asked',CASE WHEN ${waitingLookSql} IS ?9 THEN ${askedLook} ELSE ${answeredLook} END) FROM server_operator
      WHERE ${operator} AND ${policy} ON CONFLICT(key) DO UPDATE SET value=excluded.value RETURNING key id`,
  automatic: `${insert}
      SELECT ?7,${SERVER_UPDATE_PROTOCOL},?6,?8,?9,NULL,${revision},'pending' FROM server_operator
      WHERE ${discovery} AND ${automatic} AND ${idle}
      AND NOT coalesce((SELECT r.policy_revision=${revision} AND (r.state='settled' OR (r.reason='${NOT_NOW}' AND r.cancelled_at>?9-${NOT_NOW_MS}))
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
  ended: "SELECT result FROM server_update_requests WHERE attempt=?1 AND state='settled' ORDER BY rowid DESC LIMIT 1",
  reconcile: `UPDATE server_operator SET serving_version=?5,serving_release=?6,newest_release=NULL
      WHERE ${operator} AND ${unaccepted}
      RETURNING id`,
} as const;
