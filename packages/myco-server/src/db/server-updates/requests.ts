import {
  personRequest, personRequestSql, type Observation, type ServerUpdateHint, type ServerUpdateState, type UpdateTarget,
} from '@goondocks/myco-shared/server-update';
import type { RelationalStore } from '../../core/adapters.js';
import { first, read, readSet, write } from '../index.js';
import { heldRunSql } from '../run-statuses.js';

type Receipt = { id: string };
export const request = write<ReturnType<typeof personRequest>['values'], Receipt>({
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
  first(db, request.bind(...personRequest(held, target, crypto.randomUUID(), now, actor).values));
export const cancelServerUpdate = (db: RelationalStore, actor: string, now: number, id: string) =>
  first(db, cancel.bind(id, now, actor));

/** The Myco release a machine's member last reported, off its claim under `alias`. */
export const memberRelease = (alias: string): string => `json_extract(${alias}.settings_cached_values,'$."$updates".release')`;

const operator = read<[], NonNullable<ServerUpdateState['operator']> & { newestRelease: string | null }>({
  name: 'serverUpdates.operator', sql: `SELECT o.machine_id machineId,o.member_id memberId,o.bound_at boundAt,
    o.last_seen_at lastSeenAt,o.newest_release newestRelease,
    ${memberRelease('c')} memberRelease
    FROM server_operator o LEFT JOIN machine_claims c ON c.machine_id=o.machine_id AND c.member_id=o.member_id`,
});
const last = read<[], NonNullable<ServerUpdateState['lastRequest']>>({
  name: 'serverUpdates.last', sql: `SELECT id,protocol,release,channel,requested_at requestedAt,requested_by requestedBy,
    CASE WHEN requested_by IS NULL THEN policy_revision END policyRevision,
    state,accepted_at acceptedAt,cancelled_at cancelledAt,cancelled_by cancelledBy,
    result,reason,next_step nextStep,reported_at reportedAt FROM server_update_requests ORDER BY rowid DESC LIMIT 1`,
});
const jobsHeld = read<[now: number], { jobs: number }>({ name: 'serverUpdates.runningJobs', sql: `SELECT COUNT(*) AS jobs FROM agent_runs r WHERE ${heldRunSql('?1')}` });
export async function readServerUpdates(db: RelationalStore, now: number) {
  const [[bound], [latest], [running]] = await readSet(db, operator.bind(), last.bind(), jobsHeld.bind(now));
  const answer = { lastRequest: latest ?? null, runningJobs: running!.jobs };
  if (!bound) return { newestRelease: null, operator: null, ...answer };
  const { newestRelease, ...binding } = bound;
  return { newestRelease, operator: binding, ...answer };
}

/** The operator's last contact counts by this step, so a page showing it is read again now and then, not at every contact. */
const CONTACT_STEP_MS = 10 * 60_000;
const changes = read<[], Record<string, string | number | null>>({
  name: 'serverUpdates.changes', sql: `SELECT o.generation,o.last_seen_at/${CONTACT_STEP_MS} AS contact,o.serving_release,o.newest_release,p.automatic,p.revision,p.channel,r.id,r.state,r.result,r.reason,r.reported_at
    FROM server_update_policy p LEFT JOIN server_operator o ON o.id=1
    LEFT JOIN server_update_requests r ON r.rowid=(SELECT MAX(rowid) FROM server_update_requests)`,
});
/** What an administrator's reads of server updates answer from, as one text that differs once any of it does. */
export const serverUpdateChanges = async (db: RelationalStore): Promise<string> => JSON.stringify(Object.values(await first(db, changes.bind()) ?? {}));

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

const setup = read<[machine: string, member: string, fingerprint: string], { id: number }>({
  name: 'serverUpdates.setup', sql: 'SELECT id FROM server_operator WHERE machine_id=?1 AND member_id=?2 AND fingerprint=?3',
});
export const operatorSetup = (db: RelationalStore, machine: string, member: string, fingerprint: string) =>
  first(db, setup.bind(machine, member, fingerprint));
