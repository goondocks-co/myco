/**
 * The repositories a member's machine met and could not capture, as the machine or the Deployment reports them.
 *
 * One row per machine and repository, keyed by the repository key the member derives from its path. A repository is
 * named by its folder name alone, and by the names of the nearest folders around it, never by a path, so no home
 * directory reaches the Deployment. A report counts one more miss and keeps the latest reason; a connection, the member's revocation, or a month with no report deletes the row.
 */
import { DISMISSED_ROOTS_LEAF, QUIET_FOLDERS_LEAF, type EnclosingFolder, type HeldState, type UncapturedReason } from '@goondocks/myco-shared/member-protocol';
import type { RelationalStore } from '../../core/adapters.js';
import { read, rows, write, type Bound } from '../index.js';
import { projectRemoteNameSql } from '../storage/project-remote-name.js';

/** One report of a repository a machine could not capture. */
interface UncapturedReport {
  machineId: string;
  memberId: string;
  rootKey: string;
  label: string;
  remote: string | null;
  reason: UncapturedReason;
  /** What the machine holds of the repository's capture, as it says; the machine is its authority. */
  held: HeldState;
  /** How many sessions met the repository after the machine last reported it. */
  sessions: number;
  /** The folders around it, nearest first; none from a machine that names none. */
  folders: readonly EnclosingFolder[];
  now: number;
}

/** Whether the machine's member dismissed the repository from "Needs you", read in the statement that would list it. */
const DISMISSED = `EXISTS (SELECT 1 FROM machine_settings s WHERE s.machine_id = ?1 AND s.leaf = '${DISMISSED_ROOTS_LEAF}'
  AND json_valid(s.value) AND json_type(s.value, '$."' || ?2 || '"') IS NOT NULL)`;
/** Whether a folder around it is one the member chose never to be asked about, read in the same statement. */
const IN_QUIET_FOLDER = `EXISTS (SELECT 1 FROM machine_settings s, json_each(?11) f WHERE s.machine_id = ?1 AND s.leaf = '${QUIET_FOLDERS_LEAF}'
  AND json_valid(s.value) AND json_type(s.value, '$."' || json_extract(f.value, '$.key') || '"') IS NOT NULL)`;

/** The reason of a repository with no folder left on its machine: one report for each remote. */
const GONE: UncapturedReason = 'folder_gone';
const record = write<[machine: string, root: string, member: string, label: string, remote: string | null, reason: string,
  firstMisses: number, held: string, now: number, sessions: number, folders: string], { machine_id: string }>({ name: 'uncaptured.record', sql:
  `INSERT INTO uncaptured_roots (machine_id, root_key, member_id, label, remote, reason, misses, held, first_seen_at, last_seen_at, folders)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?9, ?11 WHERE NOT ${DISMISSED} AND NOT ${IN_QUIET_FOLDER}
     ON CONFLICT (machine_id, root_key) DO UPDATE SET label = excluded.label, remote = excluded.remote, reason = excluded.reason,
       misses = CASE WHEN excluded.reason = '${GONE}' THEN excluded.misses ELSE uncaptured_roots.misses + ?10 END, held = excluded.held, last_seen_at = excluded.last_seen_at, folders = excluded.folders
     RETURNING machine_id` });
const clear = write<[machine: string, root: string], { machine_id: string }>({ name: 'uncaptured.clear', sql:
  `DELETE FROM uncaptured_roots WHERE machine_id = ?1 AND root_key = ?2 RETURNING machine_id` });
const clearUnder = write<[machine: string, folder: string], { machine_id: string }>({ name: 'uncaptured.clearUnder', sql:
  `DELETE FROM uncaptured_roots WHERE machine_id = ?1 AND EXISTS (SELECT 1 FROM json_each(uncaptured_roots.folders) f WHERE json_extract(f.value, '$.key') = ?2)
     RETURNING machine_id` });
const clearMany = write<[machine: string, roots: string], { machine_id: string }>({ name: 'uncaptured.clearMany', sql:
  `DELETE FROM uncaptured_roots WHERE machine_id = ?1 AND root_key IN (SELECT value FROM json_each(?2)) RETURNING machine_id` });
const clearSpokenFor = write<[machine: string, remote: string], { machine_id: string }>({ name: 'uncaptured.clearSpokenFor', sql:
  `DELETE FROM uncaptured_roots WHERE machine_id = ?1 AND reason = '${GONE}' AND ${projectRemoteNameSql('remote')} = ${projectRemoteNameSql('?2')}
     AND (EXISTS (SELECT 1 FROM project_remotes r WHERE r.remote = ${projectRemoteNameSql('?2')})
       OR EXISTS (SELECT 1 FROM uncaptured_roots o WHERE o.machine_id = ?1 AND o.reason <> '${GONE}' AND ${projectRemoteNameSql('o.remote')} = ${projectRemoteNameSql('?2')}))
     RETURNING machine_id` });
const remoteless = read<[machine: string, member: string], { root_key: string; label: string }>({ name: 'uncaptured.remoteless', sql:
  `SELECT root_key, label FROM uncaptured_roots WHERE machine_id = ?1 AND member_id = ?2 AND remote IS NULL ORDER BY root_key` });
const held = write<[held: string, machine: string, root: string], { machine_id: string }>({ name: 'uncaptured.held', sql:
  `UPDATE uncaptured_roots SET held = ?1 WHERE machine_id = ?2 AND root_key = ?3 RETURNING machine_id` });
const prune = write<[before: number, batch: number], { machine_id: string }>({ name: 'uncaptured.prune', sql:
  `DELETE FROM uncaptured_roots WHERE rowid IN (SELECT rowid FROM uncaptured_roots WHERE last_seen_at < ?1 ORDER BY last_seen_at LIMIT ?2)
     RETURNING machine_id` });

/**
 * Record a report: a first one writes the row, a later one keeps the latest reason, name, remote and hold, and counts
 * the sessions that met the repository after the last. `misses` counts sessions, never attempts: for a repository with no
 * folder left, those that wait now. A repository its
 * member dismissed, or one in a folder they chose never to be asked about, is not recorded, decided in this one
 * statement, so no report sent before its machine heard of the choice can list it again.
 */
export function recordUncaptured(r: UncapturedReport): Bound<{ machine_id: string }, 'write'> {
  return record.bind(r.machineId, r.rootKey, r.memberId, r.label, r.remote, r.reason, Math.max(r.sessions, 1), r.held, r.now, r.sessions, JSON.stringify(r.folders));
}

/** Forget a repository once it is connected. */
export const clearUncaptured = (machineId: string, rootKey: string): Bound<{ machine_id: string }, 'write'> => clear.bind(machineId, rootKey);

/**
 * Forget a repository with no folder left on the machine where nothing needs asking about it: a Project holds its remote,
 * so its sessions are sent, or a folder of it that is still there is asked about. Goes with every report that names a remote.
 */
export const clearSpokenForRemote = (machineId: string, remote: string): Bound<{ machine_id: string }, 'write'> => clearSpokenFor.bind(machineId, remote);

/** Forget every repository of a machine that lies in one folder, by the folder's key. */
export const clearUncapturedUnder = (machineId: string, folderKey: string): Bound<{ machine_id: string }, 'write'> => clearUnder.bind(machineId, folderKey);

/** Forget each repository of a machine that `rootKeys` names. */
export const clearUncapturedRoots = (machineId: string, rootKeys: readonly string[]): Bound<{ machine_id: string }, 'write'> => clearMany.bind(machineId, JSON.stringify(rootKeys));

/** The folders with no git remote a member's machine reported and nobody answered yet, by key and folder name. */
export const remotelessRoots = async (db: RelationalStore, machineId: string, memberId: string): Promise<Array<{ rootKey: string; label: string }>> =>
  (await rows(db, remoteless.bind(machineId, memberId))).map(({ root_key: rootKey, label }) => ({ rootKey, label }));

/** Record that a machine no longer holds a repository's capture: past its cap, or discarded with age. */
export const heldUncaptured = (machineId: string, rootKey: string, state: Exclude<HeldState, 'held'>): Bound<{ machine_id: string }, 'write'> => held.bind(state, machineId, rootKey);

/** How long a repository no machine reports again stays listed. */
export const UNCAPTURED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Forget repositories no machine has reported for `UNCAPTURED_RETENTION_MS`, at most `batch` of them, oldest first; answers how many it forgot. */
export async function pruneUncaptured(db: RelationalStore, now: number, batch: number): Promise<number> {
  return (await rows(db, prune.bind(now - UNCAPTURED_RETENTION_MS, batch))).length;
}
