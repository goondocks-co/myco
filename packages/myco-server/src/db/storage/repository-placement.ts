/** What a repository's placement was decided on, asserted again in the commit that acts on it. */
import { assertion, refusalCode, type Bound } from '../index.js';
import { projectRemoteName } from './project-remote-name.js';

/** The evidence moved after the decision: nothing was written, and a new request is decided on what holds then. */
export const PLACEMENT_CHANGED = refusalCode('repository_placement_changed');

const told = assertion<[machine: string, root: string, entry: string | null]>({ name: 'storage.repositoryStillTold', refusal: PLACEMENT_CHANGED,
  when: `(SELECT j.value FROM machine_settings s, json_each(CASE WHEN json_valid(s.value) THEN s.value ELSE '{}' END) j
    WHERE s.machine_id=?1 AND s.leaf='capture.connect_roots' AND j.key=?2 AND j.type='text') IS ?3` });
const holder = assertion<[remote: string, project: string | null]>({ name: 'storage.remoteStillHeld', refusal: PLACEMENT_CHANGED,
  when: '(SELECT project_id FROM project_remotes WHERE remote=?1) IS ?2' });
const reported = assertion<[machine: string, root: string, member: string, remote: string | null]>({ name: 'storage.repositoryStillReported', refusal: PLACEMENT_CHANGED,
  when: 'EXISTS (SELECT 1 FROM uncaptured_roots WHERE machine_id=?1 AND root_key=?2 AND member_id=?3 AND remote IS ?4)' });

const remoteless = assertion<[machine: string, member: string, roots: string]>({ name: 'storage.repositoriesStillRemoteless', refusal: PLACEMENT_CHANGED,
  when: `NOT EXISTS (SELECT 1 FROM json_each(?3) j WHERE NOT EXISTS (SELECT 1 FROM uncaptured_roots WHERE machine_id=?1 AND root_key=j.value AND member_id=?2 AND remote IS NULL))` });

/** The machine is still told the same of the repository: `entry` is the stored text, null for none. */
export const stillTold = (machineId: string, rootKey: string, entry: string | null): Bound => told.bind(machineId, rootKey, entry);
/** The same Project still holds the remote, or still none does. */
export const stillHeld = (remote: string, projectId: string | null): Bound => holder.bind(projectRemoteName(remote), projectId);
/** The member's machine still reports the repository, with the same remote. */
export const stillReported = (machineId: string, rootKey: string, memberId: string, remote: string | null): Bound => reported.bind(machineId, rootKey, memberId, remote);
/** The member's machine still reports each of the repositories, with no remote. */
export const stillRemoteless = (machineId: string, memberId: string, rootKeys: readonly string[]): Bound => remoteless.bind(machineId, memberId, JSON.stringify(rootKeys));
