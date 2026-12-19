/**
 * Git remotes as Project names: which Project a remote names, and binding one. The many spellings of one repository
 * normalize to one name, and `remote` is the primary key, so one remote names at most one Project. A remote a Project
 * holds stays with it.
 */
import type { RelationalStore } from '../../core/adapters.js';
import { assertion, read, refusalCode, write, type Bound } from '../index.js';
import { boundWriteGuardStore } from '../kernel/guarded-store.js';
import { projectRemoteName } from './project-remote-name.js';

const holderId = read<[remote: string], { projectId: string }>({ name: 'storage.remoteProject', sql:
  'SELECT project_id AS projectId FROM project_remotes WHERE remote = ?1' });
const bind = write<[remote: string, project: string, now: number, boundBy: string | null], { remote: string }>({ name: 'storage.bindRemote', sql:
  'INSERT OR IGNORE INTO project_remotes (remote, project_id, first_seen_at, bound_by) VALUES (?1, ?2, ?3, ?4) RETURNING remote' });

/** Reads the Project a remote names. */
export const remoteProject = (remote: string): Bound<{ projectId: string }, 'read'> => holderId.bind(projectRemoteName(remote));

/** A remote as one member bound it to one Project. */
export interface BoundRemote { projectId: string; remote: string; boundBy: string | null }

/** The write that binds a remote nothing holds yet. */
export const remoteBinding = ({ remote, projectId, boundBy }: BoundRemote, now: number): Bound<{ remote: string }, 'write'> =>
  bind.bind(projectRemoteName(remote), projectId, now, boundBy);

const bindingHeld = assertion<[remote: string, project: string, boundBy: string | null]>({ name: 'storage.remoteBindingHeld',
  refusal: refusalCode('remote_binding_changed'), when: 'EXISTS (SELECT 1 FROM project_remotes WHERE remote=?1 AND project_id=?2 AND bound_by IS ?3)' });

/** Every write through the store commits only while the remote is still bound as it was. */
export const whileBound = (db: RelationalStore, { remote, projectId, boundBy }: BoundRemote): RelationalStore =>
  boundWriteGuardStore(db, () => bindingHeld.bind(projectRemoteName(remote), projectId, boundBy), error => { throw error; });
