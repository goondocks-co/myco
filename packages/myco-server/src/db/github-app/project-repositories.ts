import type { RelationalStore } from '../../core/adapters.js';
import { read, readSet } from '../index.js';
import { memberWritePredicate } from '../auth/write-predicates.js';

/** A live Project whose repository is connected, by GitHub's ids. */
export interface ConnectedProject { projectId: string; name: string; installationId: number; repositoryId: number }
/** A live Project with no repository, none a person disconnected, and a GitHub remote an administrator bound. */
export interface AutomaticCandidate { projectId: string; name: string }
/** A GitHub remote no administrator bound, of a live unconnected Project, with the member it came from. */
export interface RemoteForAdministrator { projectId: string; name: string; remote: string; boundBy: string | null }
/** One remote of a Project, and whether the member who bound it is an administrator in good standing now. */
export interface RemoteBinding { remote: string; boundBy: string | null; automatic: boolean }

const connected = read<[limit: number], ConnectedProject>({ name: 'githubApp.connectedProjects', sql: `
  SELECT p.project_id AS projectId,p.name,r.github_installation_id AS installationId,r.github_repository_id AS repositoryId
    FROM project_repositories r JOIN projects p ON p.project_id=r.project_id
   WHERE p.archived_at IS NULL ORDER BY r.updated_at DESC,p.project_id LIMIT ?1` });
const connectedCount = read<[], { count: number }>({ name: 'githubApp.connectedProjectCount', sql: `
  SELECT COUNT(*) AS count FROM project_repositories r JOIN projects p ON p.project_id=r.project_id WHERE p.archived_at IS NULL` });
const liveCount = read<[], { count: number }>({ name: 'githubApp.liveProjectCount', sql: 'SELECT COUNT(*) AS count FROM projects WHERE archived_at IS NULL' });
/** GitHub remotes sort between `github.com/` and `github.com0`, so the primary key bounds the read. */
const GITHUB_REMOTE = (alias: string) => `${alias}.remote>='github.com/' AND ${alias}.remote<'github.com0'`;
/** The member who bound the remote may connect a repository by hand now: a live administrator or the Deployment's owner. */
const BOUND_BY_ADMINISTRATOR = (alias: string) => memberWritePredicate(`${alias}.bound_by`, 'NULL');
const OPEN_PROJECT = `p.archived_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM project_repositories c WHERE c.project_id=p.project_id)
     AND NOT EXISTS (SELECT 1 FROM project_repository_disconnects d WHERE d.project_id=p.project_id)`;

const automatic = read<[after: string, limit: number, project: string | null], AutomaticCandidate>({ name: 'githubApp.automaticCandidates', sql: `
  SELECT p.project_id AS projectId,p.name FROM projects p
   WHERE p.project_id>?1 AND (?3 IS NULL OR p.project_id=?3) AND ${OPEN_PROJECT}
     AND EXISTS (SELECT 1 FROM project_remotes r WHERE r.project_id=p.project_id AND ${GITHUB_REMOTE('r')} AND ${BOUND_BY_ADMINISTRATOR('r')})
   ORDER BY p.project_id LIMIT ?2` });
const forAdministrator = read<[after: string, limit: number], RemoteForAdministrator>({ name: 'githubApp.remotesForAdministrator', sql: `
  SELECT p.project_id AS projectId,p.name,r.remote,r.bound_by AS boundBy FROM project_remotes r JOIN projects p ON p.project_id=r.project_id
   WHERE r.remote>?1 AND ${GITHUB_REMOTE('r')} AND ${OPEN_PROJECT} AND NOT ${BOUND_BY_ADMINISTRATOR('r')}
   ORDER BY r.remote LIMIT ?2` });
const bindings = read<[project: string], { remote: string; boundBy: string | null; automatic: number }>({ name: 'githubApp.remoteBindings', sql: `
  SELECT r.remote,r.bound_by AS boundBy,CASE WHEN ${BOUND_BY_ADMINISTRATOR('r')} THEN 1 ELSE 0 END AS automatic
    FROM project_remotes r WHERE r.project_id=?1 ORDER BY r.remote` });

/** Up to `limit` connected live Projects, most recently connected first, how many there are in all, and how many live Projects there are. */
export async function connectedProjects(db: RelationalStore, limit: number): Promise<{ projects: ConnectedProject[]; total: number; live: number }> {
  const [projects, [count], [live]] = await readSet(db, connected.bind(limit), connectedCount.bind(), liveCount.bind());
  return { projects, total: count?.count ?? 0, live: live?.count ?? 0 };
}

/** Up to `limit` Projects, in id order after `after`, that Myco connects by a remote with no person; or only `projectId`. */
export async function automaticCandidates(db: RelationalStore, after: string, limit: number, projectId: string | null = null): Promise<AutomaticCandidate[]> {
  const [rows] = await readSet(db, automatic.bind(after, limit, projectId));
  return rows;
}

/**
 * Up to `limit` GitHub remotes, in remote order after `after`, that no administrator bound, of live unconnected
 * Projects. A Project an administrator also joined from another remote is listed by these: when GitHub reads only the
 * repository one of these names, a person connects it.
 */
export async function remotesForAdministrator(db: RelationalStore, after: string, limit: number): Promise<RemoteForAdministrator[]> {
  const [rows] = await readSet(db, forAdministrator.bind(after, limit));
  return rows;
}

/** Every remote a Project was joined from, with who bound it and whether that member may cause a connection now. */
export async function remoteBindings(db: RelationalStore, projectId: string): Promise<RemoteBinding[]> {
  const [rows] = await readSet(db, bindings.bind(projectId));
  return rows.map((row) => ({ remote: row.remote, boundBy: row.boundBy, automatic: row.automatic === 1 }));
}


/** A live Project's connected repository, as the projects list shows it. */
export interface ProjectRepositoryListing { projectId: string; url: string; branch: string }

const listing = read<[after: string, limit: number], ProjectRepositoryListing>({ name: 'githubApp.projectRepositoryListing', sql: `
  SELECT r.project_id AS projectId,r.url,r.branch FROM project_repositories r JOIN projects p ON p.project_id=r.project_id
   WHERE r.project_id>?1 AND p.archived_at IS NULL ORDER BY r.project_id LIMIT ?2` });

/** One page of live Projects' connected repositories in Project id order, after `after`, and the id the next page starts after. */
export async function projectRepositoryListing(db: RelationalStore, after: string, limit: number): Promise<{ repositories: ProjectRepositoryListing[]; cursor: string | null }> {
  const [rows] = await readSet(db, listing.bind(after, limit + 1));
  const repositories = rows.slice(0, limit);
  return { repositories, cursor: rows.length > limit ? repositories.at(-1)!.projectId : null };
}
