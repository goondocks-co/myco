import type { RelationalStore } from '../../core/adapters.js';
import { assertion, commit, read, readSet, refusalCode, refused, write } from '../index.js';
import type { Bound } from '../kernel/statement.js';
import { memberWritePredicate } from '../auth/write-predicates.js';
import { releaseDueAfterConnectionChange } from '../release/due.js';

/** A Project's repository: one GitHub repository reached through one App installation, both named by GitHub's ids. */
export interface ConnectionRow {
  revision: string;
  url: string;
  branch: string;
  repositoryId: number;
  installationId: number;
  updatedAt: number;
  updatedBy: string;
}

const row = read<[project: string], ConnectionRow>({
  name: 'storage.repositoryConnection',
  sql: `
  SELECT revision,url,branch,github_repository_id AS repositoryId,github_installation_id AS installationId,updated_at AS updatedAt,updated_by AS updatedBy
    FROM project_repositories WHERE project_id=?1`,
});
const REPOSITORY_REVISION_CONFLICT = refusalCode('repository_revision_conflict');
const unchanged = assertion<[project: string, revision: string | null]>({
  name: 'storage.repositoryUnchanged',
  refusal: REPOSITORY_REVISION_CONFLICT, when: `(SELECT revision FROM project_repositories WHERE project_id=?1) IS ?2`,
});
const put = write<[project: string, revision: string, url: string, branch: string, repository: number, installation: number, at: number, by: string], { revision: string }>({
  name: 'storage.putRepository',
  sql: `
  INSERT INTO project_repositories(project_id,revision,url,branch,github_repository_id,github_installation_id,updated_at,updated_by) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)
    ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision,url=excluded.url,branch=excluded.branch,
      github_repository_id=excluded.github_repository_id,github_installation_id=excluded.github_installation_id,
      updated_at=excluded.updated_at,updated_by=excluded.updated_by RETURNING revision`,
});
const remove = write<[project: string], { revision: string }>({
  name: 'storage.removeRepository',
  sql: 'DELETE FROM project_repositories WHERE project_id=?1 RETURNING revision',
});

/** When and by whom a person disconnected a Project from its repository; Myco does not reconnect it by itself. */
export interface RepositoryDisconnect { at: number; by: string }

const disconnectRow = read<[project: string], RepositoryDisconnect>({
  name: 'storage.repositoryDisconnect',
  sql: 'SELECT disconnected_at AS at,disconnected_by AS by FROM project_repository_disconnects WHERE project_id=?1',
});
const DISCONNECTED_BY_PERSON = refusalCode('repository_disconnected_by_person');
const notDisconnected = assertion<[project: string]>({
  name: 'storage.repositoryNotDisconnected',
  refusal: DISCONNECTED_BY_PERSON, when: 'NOT EXISTS(SELECT 1 FROM project_repository_disconnects WHERE project_id=?1)',
});
const NOT_BOUND_BY_ADMINISTRATOR = refusalCode('remote_not_bound_by_administrator');
/** The remote names this Project and the member who bound it may connect a repository by hand now. */
const boundByAdministrator = assertion<[project: string, remote: string]>({
  name: 'storage.remoteBoundByAdministrator',
  refusal: NOT_BOUND_BY_ADMINISTRATOR,
  when: `EXISTS(SELECT 1 FROM project_remotes r WHERE r.project_id=?1 AND r.remote=?2 AND ${memberWritePredicate('r.bound_by', 'NULL')})`,
});
/**
 * The Project is live and was joined from exactly the remotes Myco's decision read. A remote bound meanwhile could name
 * a second repository, so the write ends as it does over a moved revision and the next pass decides again.
 */
const remotesAsRead = assertion<[project: string, remotes: string]>({
  name: 'storage.projectRemotesAsRead',
  refusal: REPOSITORY_REVISION_CONFLICT,
  when: `EXISTS(SELECT 1 FROM projects p WHERE p.project_id=?1 AND p.archived_at IS NULL)
    AND NOT EXISTS(SELECT 1 FROM project_remotes r WHERE r.project_id=?1 AND r.remote NOT IN (SELECT value FROM json_each(?2)))`,
});
const markDisconnected = write<[project: string, at: number, by: string]>({
  name: 'storage.markRepositoryDisconnected',
  sql: `INSERT INTO project_repository_disconnects(project_id,disconnected_at,disconnected_by) VALUES(?1,?2,?3)
    ON CONFLICT(project_id) DO UPDATE SET disconnected_at=excluded.disconnected_at,disconnected_by=excluded.disconnected_by`,
});
const clearDisconnected = write<[project: string]>({
  name: 'storage.clearRepositoryDisconnected',
  sql: 'DELETE FROM project_repository_disconnects WHERE project_id=?1',
});

export async function repositoryConnection(db: RelationalStore, projectId: string): Promise<ConnectionRow | null> {
  const [[current]] = await readSet(db, row.bind(projectId));
  return current ?? null;
}

export async function repositoryDisconnect(db: RelationalStore, projectId: string): Promise<RepositoryDisconnect | null> {
  const [[current]] = await readSet(db, disconnectRow.bind(projectId));
  return current ?? null;
}

/**
 * Who writes a connection: a person, whose connection clears a disconnect, or Myco by the remote it names, which a
 * disconnect refuses and which only a remote an administrator bound may cause. `remotes` are all the Project's remotes
 * as the decision read them.
 */
export type ConnectionAuthor = { kind: 'person' } | { kind: 'remote'; remote: string; remotes: readonly string[] };
export type ChangeOutcome = 'changed' | 'moved' | 'disconnected' | 'not_administrator';

/**
 * Write or remove a connection only over the revision the caller read, with its disconnect fact in the same commit. A
 * release check in flight for the Project ends in that commit too, so none publishes what it read from the previous
 * repository. Answers 'moved' when the revision moved and 'disconnected' when a person's disconnect refused Myco's write.
 */
async function change(db: RelationalStore, projectId: string, previous: string | null, guards: readonly Bound[], writes: readonly Bound[]): Promise<ChangeOutcome> {
  try {
    await commit(db, unchanged.bind(projectId, previous), ...guards, ...writes, releaseDueAfterConnectionChange(projectId));
    return 'changed';
  } catch (error) {
    if (refused(error, REPOSITORY_REVISION_CONFLICT)) return 'moved';
    if (refused(error, DISCONNECTED_BY_PERSON)) return 'disconnected';
    if (refused(error, NOT_BOUND_BY_ADMINISTRATOR)) return 'not_administrator';
    throw error;
  }
}

/** A person's connection clears the Project's disconnect; Myco's connection by a remote is refused while one stands, or when no administrator bound that remote. */
export const saveRepository = (db: RelationalStore, projectId: string, previous: string | null, next: ConnectionRow, author: ConnectionAuthor): Promise<ChangeOutcome> => {
  const saved = put.bind(projectId, next.revision, next.url, next.branch, next.repositoryId, next.installationId, next.updatedAt, next.updatedBy);
  return author.kind === 'person'
    ? change(db, projectId, previous, [], [saved, clearDisconnected.bind(projectId)])
    : change(db, projectId, previous, [notDisconnected.bind(projectId), boundByAdministrator.bind(projectId, author.remote),
      remotesAsRead.bind(projectId, JSON.stringify(author.remotes))], [saved]);
};

/** A person's removal, which Myco then leaves disconnected. */
export const removeRepository = (db: RelationalStore, projectId: string, previous: string, by: string, at: number): Promise<ChangeOutcome> =>
  change(db, projectId, previous, [], [remove.bind(projectId), markDisconnected.bind(projectId, at, by)]);
