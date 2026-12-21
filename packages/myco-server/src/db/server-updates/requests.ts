import {
  personRequestSql, type Observation, type ServerChannel, type ServerUpdateHint, type ServerUpdateState, type UpdateTarget,
} from '@goondocks/myco-shared/server-update';
import type { RelationalStore } from '../../core/adapters.js';
import { first, read, readSet, write } from '../index.js';

type Receipt = { id: string };
const request = write<[
  fingerprint: string, version: string, serving: string, generation: string, configured: ServerChannel | null,
  id: string, release: string, channel: ServerChannel, now: number, actor: string,
], Receipt>({
  name: 'serverUpdates.request', sql: personRequestSql,
});
const cancel = write<[id: string, now: number, actor: string], Receipt>({
  name: 'serverUpdates.cancel', sql: `UPDATE server_update_requests SET state='cancelled',cancelled_at=?2,cancelled_by=?3
    WHERE id=?1 AND state='pending' RETURNING id`,
});
const cancelAutomatic = write<[now: number, actor: string, disable: number, channel: string | null]>({
  name: 'serverUpdates.cancelAutomatic', sql: `UPDATE server_update_requests SET state='cancelled',cancelled_at=?1,cancelled_by=?2
    WHERE state='pending' AND requested_by IS NULL
      AND (?3=1 OR ?4 IS NOT (SELECT p.channel FROM server_update_policy p))`,
});
export const retireAutomatic = (now: number, actor: string, change: 'disable' | { channel: unknown }) =>
  change === 'disable' ? cancelAutomatic.bind(now, actor, 1, null)
    : cancelAutomatic.bind(now, actor, 0, typeof change.channel === 'string' ? change.channel : null);

const observation = read<[], Observation>({
  name: 'serverUpdates.observation', sql: `SELECT o.generation,o.fingerprint,o.serving_version servingVersion,o.serving_release servingRelease,
    o.newest_release newestRelease,p.channel configuredChannel FROM server_operator o CROSS JOIN server_update_policy p`,
});
export const observeOperator = (db: RelationalStore) => first(db, observation.bind());
export const requestServerUpdate = (db: RelationalStore, actor: string, now: number, target: UpdateTarget, held: Observation) =>
  first(db, request.bind(held.fingerprint, held.servingVersion, held.servingRelease, held.generation, held.configuredChannel,
    crypto.randomUUID(), target.release, target.channel, now, actor));
export const cancelServerUpdate = (db: RelationalStore, actor: string, now: number, id: string) =>
  first(db, cancel.bind(id, now, actor));

const operator = read<[], NonNullable<ServerUpdateState['operator']> & { newestRelease: string | null }>({
  name: 'serverUpdates.operator', sql: `SELECT o.machine_id machineId,o.member_id memberId,o.bound_at boundAt,
    o.last_seen_at lastSeenAt,o.newest_release newestRelease,
    json_extract(c.settings_cached_values,'$."$updates".release') memberRelease
    FROM server_operator o LEFT JOIN machine_claims c ON c.machine_id=o.machine_id AND c.member_id=o.member_id`,
});
const last = read<[], NonNullable<ServerUpdateState['lastRequest']>>({
  name: 'serverUpdates.last', sql: `SELECT id,protocol,release,channel,requested_at requestedAt,requested_by requestedBy,
    CASE WHEN requested_by IS NULL THEN policy_revision END policyRevision,
    state,accepted_at acceptedAt,cancelled_at cancelledAt,cancelled_by cancelledBy,
    result,reason,next_step nextStep,reported_at reportedAt FROM server_update_requests ORDER BY rowid DESC LIMIT 1`,
});
export async function readServerUpdates(db: RelationalStore) {
  const [[held], [latest]] = await readSet(db, operator.bind(), last.bind());
  const lastRequest = latest ?? null;
  if (!held) return { newestRelease: null, operator: null, lastRequest };
  const { newestRelease, ...binding } = held;
  return { newestRelease, operator: binding, lastRequest };
}

const contact = (name: string, predicate: string) => ({
  matches: read<[string, string | null], { generation: string }>({
    name: `serverUpdates.${name}Match`, sql: `SELECT generation FROM server_operator WHERE ${predicate}`,
  }),
  touch: write<[string, string | null, number, string], { pending: number }>({
    name: `serverUpdates.${name}`, sql: `UPDATE server_operator SET last_seen_at=max(coalesce(last_seen_at,0),?3)
      WHERE ${predicate} AND generation=?4 RETURNING EXISTS(SELECT 1 FROM server_update_requests WHERE state='pending') pending`,
  }),
});
const member = contact('memberContact', 'machine_id=?1 AND member_id=?2');
// An approved runner shares the hint and contact time of its registered machine. Neither grants update authority.
const runner = contact('runnerContact', `?2 IS NULL AND machine_id=(SELECT machine_id FROM runners WHERE id=?1 AND state<>'removed')`);

export async function updateHint(db: RelationalStore, who: { machineId: string; memberId: string } | { runnerId: string }, now: number): Promise<ServerUpdateHint> {
  const [route, id, owner] = 'runnerId' in who ? [runner, who.runnerId, null] as const : [member, who.machineId, who.memberId] as const;
  const match = await first(db, route.matches.bind(id, owner));
  if (!match) return {};
  return (await first(db, route.touch.bind(id, owner, now, match.generation)))?.pending === 1 ? { serverUpdatePending: true } : {};
}

/** A single snapshot for the hosted operator, including an admission whose answer was lost. */
export const HOSTED_UPDATE_SQL = `SELECT o.machine_id machineId,o.member_id memberId,o.fingerprint,
  o.serving_version servingVersion,o.serving_release servingRelease,o.newest_release newestRelease,
  p.channel configuredChannel,p.revision,p.automatic,r.id,r.protocol,r.state,r.attempt,r.release,r.channel,r.predecessor
  FROM server_update_policy p LEFT JOIN server_operator o ON o.id=1
  LEFT JOIN server_update_requests r ON r.state='pending' OR r.state='accepted'`;

const setup = read<[machine: string, member: string, fingerprint: string], { id: number }>({
  name: 'serverUpdates.setup', sql: 'SELECT id FROM server_operator WHERE machine_id=?1 AND member_id=?2 AND fingerprint=?3',
});
export const operatorSetup = (db: RelationalStore, machine: string, member: string, fingerprint: string) =>
  first(db, setup.bind(machine, member, fingerprint));
