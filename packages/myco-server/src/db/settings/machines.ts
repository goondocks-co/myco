import { MACHINE_UPDATE_LEAVES } from '@goondocks/myco-shared/member-protocol';
import type { RelationalStore } from '../../core/adapters.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { admittedStatement, bindAdmitted } from '../auth/admitted-page.js';
import { assertion, commit, commitNamed, first, read, refusalCode, refused, rows, write, type Bound, type Statement } from '../index.js';
import { moveMachines } from '../meta/marks.js';
import { CONNECT_ROOTS_LEAF, rootDocumentsOf, rootDocumentsRead } from './admission.js';

/** The machine's claimant is still the actor and still a live member: a claim revoked mid-request never writes. */
const claimedBy = (machine: string, member: string): string => `EXISTS (SELECT 1 FROM machine_claims claim JOIN members member ON member.id = claim.member_id
  WHERE claim.machine_id = ${machine} AND claim.member_id = ${member} AND member.revoked_at IS NULL)`;

export interface MachineSettingRow {
  /** The one Project the sign-in these rows are for may be told of, or null for every one its reader sees. */
  bound: string | null;
  settings_report_order: number;
  leaf: string | null; value: string | null; updated_at: number | null; updated_by: string | null;
  settings_revision: number; settings_cached_revision: string | null; settings_cached_values: string | null; settings_contract_supported: number;
}

const claimant = read<[machine: string], { member_id: string }>({ name: 'machineSettings.claimant', sql: 'SELECT member_id FROM machine_claims WHERE machine_id=?1' });

const unseen = (entry: string) => `NOT EXISTS (SELECT 1 FROM v WHERE v.project_id=${entry}.value)`;
/** The connections in `document` without those to a Project `withheld`; the stored text itself where there is none, so one that cannot be read still reads so. */
function connectionsIn(document: string, withheld: (entry: string) => string): string {
  const outside = `j.type='text' AND j.value<>'' AND (${withheld('j')})`;
  return `CASE WHEN EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${document}) THEN ${document} END) j WHERE typeof(j.key)='text' AND ${outside})
    THEN (SELECT json_group_object(j.key,json(CASE WHEN j.type IN ('object','array') THEN j.value WHEN j.type IN ('true','false') THEN j.type ELSE json_quote(j.value) END))
      FROM json_each(${document}) j WHERE NOT (${outside})) ELSE ${document} END`;
}
/** Whose machines or sign-ins a statement ends: one person's, or everybody's where it is bound to no member. */
export type Whose = 'person' | 'everybody';
export const ofMember = (column: string, whose: Whose): string => whose === 'person' ? `${column}=?1` : '?1 IS NULL';
/**
 * The machines of `whose` lose every connection to a Project that `left` holds for, while `within` holds. A document that
 * names none, or that cannot be read, stays exactly as it is stored.
 */
export const clearConnections = (name: string, left: (project: string) => string, within: string, whose: Whose = 'person'): Statement<[member: string | null, project: string | null, actor: string, now: number], never, 'write'> => write({
  name: `machineSettings.${name}`,
  sql: `WITH kept AS (SELECT s.machine_id,${connectionsIn('s.value', entry => left(`${entry}.value`))} AS value
      FROM machine_claims c CROSS JOIN machine_settings s ON s.machine_id=c.machine_id AND s.leaf='${CONNECT_ROOTS_LEAF}' WHERE ${ofMember('c.member_id', whose)})
    UPDATE machine_settings SET value=(SELECT k.value FROM kept k WHERE k.machine_id=machine_settings.machine_id),updated_at=?4,updated_by=?3
    WHERE leaf='${CONNECT_ROOTS_LEAF}' AND machine_id IN (SELECT machine_id FROM kept)
      AND value IS NOT (SELECT k.value FROM kept k WHERE k.machine_id=machine_settings.machine_id) AND ${within}`,
});
const applied = `json_extract(c.settings_cached_values,'$."${CONNECT_ROOTS_LEAF}"')`;
/**
 * What the member's own machine is set to, and what it last confirmed, naming only the Projects the reader may see. A
 * machine can hold several sign-ins at once and is sent a connection only to a Project the one it presents reaches: the
 * rows come once for each Project `bound` names, and once where it names none.
 */
const claimed = (name: string, bound: string) => admittedStatement<MachineSettingRow>(`machineSettings.${name}`, `,
  sent(bound) AS MATERIALIZED (${bound})
  SELECT sent.bound,s.leaf,CASE WHEN s.leaf='${CONNECT_ROOTS_LEAF}' THEN ${connectionsIn('s.value', entry => `${unseen(entry)} OR (sent.bound IS NOT NULL AND ${entry}.value<>sent.bound)`)} ELSE s.value END AS value,
    s.updated_at,s.updated_by,c.settings_report_order,c.settings_revision,c.settings_cached_revision,c.settings_contract_supported,
    CASE WHEN json_type(c.settings_cached_values,'$."${CONNECT_ROOTS_LEAF}"')='object'
      THEN json_set(c.settings_cached_values,'$."${CONNECT_ROOTS_LEAF}"',json(${connectionsIn(applied, unseen)})) ELSE c.settings_cached_values END AS settings_cached_values
  FROM machine_claims c LEFT JOIN sent LEFT JOIN machine_settings s ON s.machine_id=c.machine_id WHERE c.machine_id={machine} AND c.member_id={member} ORDER BY sent.bound`, { archived: true });
const presented = claimed('presented', 'SELECT bound_project_id FROM member_credentials WHERE id={token}');
const LIVE = 'member_id={member} AND machine_id={machine} AND revoked_at IS NULL AND expires_at>{now} AND binding_ended_at IS NULL';
/** What every live sign-in of the machine is bound to: the newest one bound to none answers for all of those. */
const everySignin = claimed('read', `SELECT DISTINCT bound_project_id FROM member_credentials INDEXED BY idx_member_bindings WHERE bound_project_id>'' AND ${LIVE}
    UNION ALL SELECT NULL WHERE EXISTS (SELECT 1 FROM member_credentials INDEXED BY idx_member_credentials_machine WHERE bound_project_id IS NULL AND ${LIVE})`);
const leafRow = read<[machine: string, leaf: string], { value: string }>({ name: 'machineSettings.leaf', sql: 'SELECT value FROM machine_settings WHERE machine_id=?1 AND leaf=?2' });

export const readClaimant = (db: RelationalStore, machine: string) => first(db, claimant.bind(machine));
/** A machine as one member reads it: whose it must be, the Projects its settings may name, and the sign-in they are sent to, or the time at which every live one counts. */
export type ClaimedMachine = { machineId: string; memberId: string; admitted: AdmittedProjects } & ({ tokenId: string } | { now: number });
/** The machine's settings as each sign-in is sent them, or no row where the member does not claim it. */
export const readMachineRows = (db: RelationalStore, { machineId, memberId, admitted, ...to }: ClaimedMachine) => {
  const values = { machine: machineId, member: memberId };
  return rows(db, 'tokenId' in to ? bindAdmitted(presented, admitted, { ...values, token: to.tokenId }) : bindAdmitted(everySignin, admitted, { ...values, now: to.now }));
};
/** The stored text of the leaves that place a machine's repositories, by leaf, or null where the member does not claim the machine. */
export const readRootDocuments = async (db: RelationalStore, machine: string, member: string) => rootDocumentsOf(await rows(db, rootDocumentsRead(machine, member)));
export const readMachineLeaf = (db: RelationalStore, machine: string, leaf: string) => first(db, leafRow.bind(machine, leaf));

const put = write<[machine: string, leaf: string, value: string, now: number, actor: string], { machine_id: string }>({ name: 'machineSettings.put', sql: `INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by)
  SELECT ?1,?2,?3,?4,?5 WHERE ${claimedBy('?1', '?5')}
  ON CONFLICT(machine_id,leaf) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at,updated_by=excluded.updated_by RETURNING machine_id` });

export async function putMachineLeaf(db: RelationalStore, input: { machine: string; leaf: string; value: string; actor: string; now: number }): Promise<boolean> {
  return (await first(db, put.bind(input.machine, input.leaf, input.value, input.now, input.actor))) !== null;
}

/** Whether the leaf still holds exactly the text the repair read. */
const held = (machine: string, leaf: string, text: string) => `EXISTS (SELECT 1 FROM machine_settings WHERE machine_id=${machine} AND leaf=${leaf} AND value=${text})`;
const bumpRevision = write<[machine: string, leaf: string, actor: string], { machine_id: string }>({ name: 'machineSettings.bumpOnReset', sql: `UPDATE machine_claims SET settings_revision=settings_revision+CASE WHEN ?2 IN (${MACHINE_UPDATE_LEAVES.map(leaf => `'${leaf}'`).join(',')}) OR EXISTS(SELECT 1 FROM machine_settings WHERE machine_id=?1 AND leaf=?2) THEN 0 ELSE 1 END
  WHERE machine_id=?1 AND ${claimedBy('?1', '?3')} RETURNING machine_id` });
const bumpRepaired = write<[machine: string, leaf: string, actor: string, invalid: string], { machine_id: string }>({ name: 'machineSettings.bumpOnRepair', sql: `UPDATE machine_claims SET settings_revision=settings_revision+CASE WHEN EXISTS(SELECT 1 FROM machine_settings WHERE machine_id=?1 AND leaf=?2) THEN 0 ELSE 1 END
  WHERE machine_id=?1 AND ${claimedBy('?1', '?3')} AND ${held('?1', '?2', '?4')} RETURNING machine_id` });
const remove = write<[machine: string, leaf: string, actor: string]>({ name: 'machineSettings.remove', sql: `DELETE FROM machine_settings WHERE machine_id=?1 AND leaf=?2 AND ${claimedBy('?1', '?3')}` });
const removeInvalid = write<[machine: string, leaf: string, actor: string, invalid: string]>({ name: 'machineSettings.removeInvalid', sql: `DELETE FROM machine_settings WHERE machine_id=?1 AND leaf=?2 AND ${claimedBy('?1', '?3')} AND ${held('?1', '?2', '?4')}` });
const repair = write<[machine: string, leaf: string, actor: string, invalid: string, value: string, now: number]>({ name: 'machineSettings.repair', sql: `UPDATE machine_settings SET value=?5,updated_at=?6,updated_by=?3 WHERE machine_id=?1 AND leaf=?2 AND ${claimedBy('?1', '?3')} AND ${held('?1', '?2', '?4')}` });

/** Clear a leaf. Answers whether the claim still stood when the revision moved. */
export async function clearMachineLeaf(db: RelationalStore, input: { machine: string; leaf: string; actor: string }): Promise<boolean> {
  const [claim] = await commit(db, bumpRevision.bind(input.machine, input.leaf, input.actor), remove.bind(input.machine, input.leaf, input.actor));
  return claim.results.length === 1;
}

/**
 * Clear or repair a server-written document, only while it still holds the invalid text this repair read. `stale` is a
 * claim that stands over a document another write has changed; `absent` is a claim that no longer stands.
 */
export async function repairMachineLeaf(db: RelationalStore, input: { machine: string; leaf: string; actor: string; invalid: string; repaired: string | null; now: number }): Promise<'landed' | 'stale' | 'absent'> {
  const { machine, leaf, actor, invalid, repaired, now } = input;
  const [landed, , claim] = await commit(db, bumpRepaired.bind(machine, leaf, actor, invalid),
    repaired === null ? removeInvalid.bind(machine, leaf, actor, invalid) : repair.bind(machine, leaf, actor, invalid, repaired, now),
    stillClaimed.bind(machine, actor));
  if (landed.results.length === 1) return 'landed';
  return claim.results.length === 1 ? 'stale' : 'absent';
}

const stillClaimed = read<[machine: string, actor: string], { held: number }>({ name: 'machineSettings.stillClaimed', sql: `SELECT 1 AS held WHERE ${claimedBy('?1', '?2')}` });

const noteContract = write<[machine: string, member: string]>({ name: 'machineSettings.noteContract', sql: 'UPDATE machine_claims SET settings_contract_supported=1 WHERE machine_id=?1 AND member_id=?2' });
export const noteMachineContract = (db: RelationalStore, machine: string, member: string) => commit(db, noteContract.bind(machine, member));

const dropSnapshots = write<[machine: string, member: string, order: number]>({ name: 'machineSettings.dropSnapshots', sql: `DELETE FROM machine_settings_snapshots WHERE machine_id=?1
  AND EXISTS (SELECT 1 FROM machine_claims WHERE machine_id=?1 AND member_id=?2 AND settings_report_order<?3)` });
const clearCache = write<[machine: string, member: string, order: number]>({ name: 'machineSettings.clearCache', sql: `UPDATE machine_claims SET settings_cached_revision=NULL,settings_cached_values=json_object('$updates',json_extract(settings_cached_values,'$.\"$updates\"')),settings_report_order=?3
  WHERE machine_id=?1 AND member_id=?2 AND settings_report_order<?3` });

/** A machine reported its cache gone: forget what it holds and what it applied, in report order. */
export const invalidateMachineCache = (db: RelationalStore, input: { machine: string; member: string; order: number }) =>
  commit(db, dropSnapshots.bind(input.machine, input.member, input.order), clearCache.bind(input.machine, input.member, input.order));

const acknowledge = write<[machine: string, member: string, revision: string, order: number]>({ name: 'machineSettings.acknowledge', sql: `WITH reported AS (
    SELECT COALESCE((SELECT leaves FROM machine_settings_snapshots WHERE machine_id=?1 AND revision=?3),
      CASE WHEN settings_cached_revision=?3 THEN settings_cached_values ELSE NULL END) AS leaves
    FROM machine_claims WHERE machine_id=?1 AND member_id=?2)
  UPDATE machine_claims SET settings_cached_revision=CASE WHEN (SELECT leaves FROM reported) IS NULL THEN NULL ELSE ?3 END,
    settings_cached_values=json_set(COALESCE((SELECT leaves FROM reported),'{}'),'$.\"$updates\"',json_extract(settings_cached_values,'$.\"$updates\"')),settings_report_order=?4
  WHERE machine_id=?1 AND member_id=?2 AND (settings_report_order<?4 OR (settings_report_order=?4 AND settings_cached_revision=?3))` });
export const acknowledgeMachineRevision = (db: RelationalStore, input: { machine: string; member: string; revision: string; order: number }) =>
  commit(db, acknowledge.bind(input.machine, input.member, input.revision, input.order));

const publish = write<[machine: string, revision: string, leaves: string, member: string, counter: number], { machine_id: string }>({ name: 'machineSettings.publish', sql: `INSERT INTO machine_settings_snapshots(machine_id,revision,leaves,sent_order)
  SELECT ?1,?2,?3,COALESCE((SELECT MAX(sent_order) FROM machine_settings_snapshots WHERE machine_id=?1),0)+1
    WHERE EXISTS (SELECT 1 FROM machine_claims WHERE machine_id=?1 AND member_id=?4 AND settings_revision=?5)
  ON CONFLICT(machine_id,revision) DO UPDATE SET leaves=excluded.leaves,sent_order=excluded.sent_order RETURNING machine_id` });
const trim = write<[machine: string, keep: number, member: string]>({ name: 'machineSettings.trim', sql: `DELETE FROM machine_settings_snapshots WHERE machine_id=?1 AND revision NOT IN (
    SELECT revision FROM machine_settings_snapshots WHERE machine_id=?1 ORDER BY sent_order DESC LIMIT ?2)
  AND EXISTS (SELECT 1 FROM machine_claims WHERE machine_id=?1 AND member_id=?3)` });

/** Record what a machine is about to be sent; false when the revision moved under it, so nothing is published. */
export async function publishMachineSnapshot(db: RelationalStore, input: { machine: string; member: string; revision: string; leaves: string; counter: number; keep: number }): Promise<boolean> {
  const { machine, member, revision, leaves, counter, keep } = input;
  const [sent] = await commit(db, publish.bind(machine, revision, leaves, member, counter), trim.bind(machine, keep, member));
  return sent.results.length === 1;
}

const insertRoots = write<[machine: string, leaf: string, value: string, now: number, actor: string], { machine_id: string }>({ name: 'machineSettings.insertRoots', sql: `INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by)
  SELECT ?1,?2,?3,?4,?5 WHERE ${claimedBy('?1', '?5')} AND NOT EXISTS (SELECT 1 FROM machine_settings WHERE machine_id=?1 AND leaf=?2) RETURNING machine_id` });
const updateRoots = write<[machine: string, leaf: string, value: string, now: number, actor: string, previous: string], { machine_id: string }>({ name: 'machineSettings.updateRoots', sql: `UPDATE machine_settings SET value=?3,updated_at=?4,updated_by=?5
  WHERE machine_id=?1 AND leaf=?2 AND value IS ?6 AND ${claimedBy('?1', '?5')} RETURNING machine_id` });

const reportUpdates = write<[machine: string, member: string, report: string, order: number]>({ name: 'machineSettings.reportUpdates', sql: `UPDATE machine_claims
  SET settings_cached_values=json_set(COALESCE(settings_cached_values,'{}'),'$."$updates"',json(?3))
  WHERE machine_id=?1 AND ${claimedBy('?1', '?2')}
    AND COALESCE(json_extract(settings_cached_values,'$."$updates".order'),-1)<?4` });

const consumeUpdate = write<[machine: string, member: string, report: string, order: number, leaf: string]>({ name: 'machineSettings.consumeUpdate', sql: `DELETE FROM machine_settings
  WHERE machine_id=?1 AND leaf=?5 AND ${claimedBy('?1', '?2')}
    AND json_extract(CASE WHEN json_valid(value) THEN value ELSE '{}' END,'$.id')=json_extract(?3,'$.requests."'||?5||'".id')
    AND json_type(?3,'$.values."'||?5||'"') IS NOT NULL
    AND EXISTS (SELECT 1 FROM machine_claims WHERE machine_id=?1 AND member_id=?2
      AND json_extract(settings_cached_values,'$."$updates".order')=?4
      AND json_extract(settings_cached_values,'$."$updates".requests."'||?5||'".id')=json_extract(?3,'$.requests."'||?5||'".id'))` });

/** Keep an ordered report and consume only the requests that the accepted report confirms. `moved` says it names another release than the last one. */
export const reportMachineUpdates = (db: RelationalStore, input: { machine: string; member: string; report: string; order: number; moved: boolean }) =>
  commit(db, reportUpdates.bind(input.machine, input.member, input.report, input.order),
    ...(input.moved ? [moveMachines.bind()] : []),
    ...MACHINE_UPDATE_LEAVES.map(leaf => consumeUpdate.bind(input.machine, input.member, input.report, input.order, leaf)));

const LEAF_MOVED = refusalCode('machine_leaf_moved');
const landed = assertion<[machine: string, leaf: string, value: string]>({ name: 'machineSettings.leafLanded', refusal: LEAF_MOVED, when:
  '(SELECT value FROM machine_settings WHERE machine_id = ?1 AND leaf = ?2) IS ?3' });

/** One leaf's edit: the stored text it was computed from (null when absent) and the text it writes. */
export interface LeafEdit { leaf: string; previous: string | null; value: string }

/**
 * Leaf edits and what belongs with them, as one commit: `guards`, then each edit over exactly the text it was computed
 * from while the actor still claims the machine, then `writes`. Answers whether anything changed, or null where a leaf
 * or the claim moved under it, with nothing written.
 */
export async function commitLeafEdits(db: RelationalStore, input: {
  machine: string; actor: string; now: number; edits: readonly LeafEdit[]; guards?: readonly Bound[]; writes?: readonly Bound[];
}): Promise<boolean | null> {
  const { machine, actor, now, edits, guards = [], writes = [] } = input;
  try {
    const results = await commitNamed(db, {
      guards, edits: edits.flatMap(({ leaf, previous, value }) => [
        previous === null ? insertRoots.bind(machine, leaf, value, now, actor) : updateRoots.bind(machine, leaf, value, now, actor, previous),
        landed.bind(machine, leaf, value),
      ]), writes,
    });
    return edits.length > 0 || results.writes.some(({ results: changed }) => changed.length > 0);
  } catch (error) {
    if (refused(error, LEAF_MOVED)) return null;
    throw error;
  }
}
