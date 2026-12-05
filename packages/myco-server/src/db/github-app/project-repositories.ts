import type { RelationalStore } from '../../core/adapters.js';
import { read, readSet } from '../index.js';

/** A live Project whose repository is connected, by GitHub's ids. */
export interface ConnectedProject { projectId: string; name: string; installationId: number; repositoryId: number }
/** One remote a live Project with no repository connected, and none a person disconnected, was joined from. */
export interface UnconnectedRemote { projectId: string; name: string; remote: string }

const connected = read<[limit: number], ConnectedProject>({ name: 'githubApp.connectedProjects', sql: `
  SELECT p.project_id AS projectId,p.name,r.github_installation_id AS installationId,r.github_repository_id AS repositoryId
    FROM project_repositories r JOIN projects p ON p.project_id=r.project_id
   WHERE p.archived_at IS NULL ORDER BY r.updated_at DESC,p.project_id LIMIT ?1` });
const connectedCount = read<[], { count: number }>({ name: 'githubApp.connectedProjectCount', sql: `
  SELECT COUNT(*) AS count FROM project_repositories r JOIN projects p ON p.project_id=r.project_id WHERE p.archived_at IS NULL` });
const liveCount = read<[], { count: number }>({ name: 'githubApp.liveProjectCount', sql: 'SELECT COUNT(*) AS count FROM projects WHERE archived_at IS NULL' });
/** Remotes on one host sort between `<host>/` and the next string past it, so the primary key bounds the read. */
const unconnectedOnHost = read<[from: string, before: string, limit: number], UnconnectedRemote>({ name: 'githubApp.unconnectedRemotes', sql: `
  SELECT p.project_id AS projectId,p.name,r.remote FROM project_remotes r JOIN projects p ON p.project_id=r.project_id
   WHERE r.remote>=?1 AND r.remote<?2 AND p.archived_at IS NULL
     AND NOT EXISTS (SELECT 1 FROM project_repositories c WHERE c.project_id=p.project_id)
     AND NOT EXISTS (SELECT 1 FROM project_repository_disconnects d WHERE d.project_id=p.project_id)
   ORDER BY r.remote LIMIT ?3` });
const remotesOf = read<[project: string], { remote: string }>({ name: 'githubApp.projectRemotes', sql:
  'SELECT remote FROM project_remotes WHERE project_id=?1 ORDER BY remote' });

/** Up to `limit` connected live Projects, most recently connected first, how many there are in all, and how many live Projects there are. */
export async function connectedProjects(db: RelationalStore, limit: number): Promise<{ projects: ConnectedProject[]; total: number; live: number }> {
  const [projects, [count], [live]] = await readSet(db, connected.bind(limit), connectedCount.bind(), liveCount.bind());
  return { projects, total: count?.count ?? 0, live: live?.count ?? 0 };
}

/** Up to `limit` remotes on `host` that live Projects with no repository, and none a person disconnected, were joined from, in remote order. */
export async function unconnectedRemotes(db: RelationalStore, host: string, limit: number): Promise<UnconnectedRemote[]> {
  const prefix = `${host}/`;
  const [rows] = await readSet(db, unconnectedOnHost.bind(prefix, `${host}${String.fromCharCode('/'.charCodeAt(0) + 1)}`, limit));
  return rows;
}

/** Every remote a Project was joined from, normalized, in order. */
export async function projectRemotes(db: RelationalStore, projectId: string): Promise<string[]> {
  const [rows] = await readSet(db, remotesOf.bind(projectId));
  return rows.map((row) => row.remote);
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
