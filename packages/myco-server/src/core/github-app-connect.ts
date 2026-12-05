import type { RemoteConnection, RemoteMatch } from '@goondocks/myco-shared/github-app-setup';
import { projectRemotes, unconnectedRemotes } from '../db/github-app/project-repositories.js';
import type { ServerEnv } from './adapters.js';
import { GitHubAccessRefused, githubAppProjects, type RepositoryChoice } from './github-app.js';
import { projectRepositories, RepositoryConflictError, RepositoryDisconnectedError } from './repositories.js';

const GITHUB_HOST = 'github.com';
/** GitHub's owner and repository names; a managed user's login carries an underscore. */
const FULL_NAME = /^[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9._-]{1,100}$/;
/** Pages of each usable installation's repositories read when matching remotes; GitHub answers 100 a page. */
export const READ_PAGES = 5;
/** Remotes of Projects with no repository considered in one pass. */
const REMOTES_PER_PASS = 200;

type Env = Pick<ServerEnv, 'db' | 'secrets' | 'outbound'>;
interface Readable { installationId: number; repository: RepositoryChoice }
interface Found { byName: Map<string, Readable>; complete: boolean }

/** The `owner/repo` a stored GitHub remote names, lower-cased; null for a remote on another host or of another shape. */
export function githubFullName(remote: string): string | null {
  if (!remote.startsWith(`${GITHUB_HOST}/`)) return null;
  const path = remote.slice(GITHUB_HOST.length + 1);
  return FULL_NAME.test(path) ? path.toLowerCase() : null;
}

/**
 * Every repository the App's usable installations read now, by lower-cased full name. A full name is unique on
 * GitHub, so one name finds at most one repository. `complete` is false when an installation page or a repository
 * page was left unread.
 */
async function readableRepositories(env: Env, now: number): Promise<Found> {
  const projects = githubAppProjects(env, () => now);
  const listed = await projects.installations(1);
  const byName = new Map<string, Readable>();
  let complete = !listed.more;
  for (const installation of listed.installations.filter((entry) => entry.approved && !entry.suspended)) {
    for (let page = 1; page <= READ_PAGES; page += 1) {
      const answer = await projects.repositories(installation.installationId, page);
      for (const repository of answer.repositories) byName.set(repository.fullName.toLowerCase(), { installationId: installation.installationId, repository });
      if (!answer.more) break;
      if (page === READ_PAGES) complete = false;
    }
  }
  return { byName, complete };
}

/** What a Project's remotes name among the readable repositories: exactly one connects; anything else says why not. */
function matchOf(remotes: readonly string[], found: Found): RemoteMatch {
  const named = remotes.flatMap((remote) => { const fullName = githubFullName(remote); return fullName === null ? [] : [{ remote, fullName }]; });
  if (named.length === 0) return { state: 'no_github_remote', remotes: [...remotes] };
  const hits = [...new Map(named.flatMap(({ remote, fullName }) => {
    const hit = found.byName.get(fullName);
    return hit === undefined ? [] : [[hit.repository.id, { remote, ...hit }] as const];
  })).values()];
  if (hits.length > 1) return { state: 'ambiguous', fullNames: hits.map((hit) => hit.repository.fullName) };
  const [hit] = hits;
  if (hit !== undefined) {
    return { state: 'readable', remote: hit.remote, installationId: hit.installationId, repositoryId: hit.repository.id, fullName: hit.repository.fullName, defaultBranch: hit.repository.defaultBranch };
  }
  return { state: found.complete ? 'unreadable' : 'unsearched', remotes: named.map(({ remote }) => remote) };
}

/** Why a Project with no repository is or is not connected by its remote, read live from GitHub. Nothing is written. */
export async function remoteMatch(env: Env, now: number, projectId: string): Promise<RemoteMatch> {
  const remotes = await projectRemotes(env.db, projectId);
  if (remotes.every((remote) => githubFullName(remote) === null)) return { state: 'no_github_remote', remotes };
  return matchOf(remotes, await readableRepositories(env, now));
}

/**
 * Connects Projects with no repository to the one repository their recorded remote names, when a usable installation
 * of the App reads exactly that repository: one Project as it first appears, or every such Project when an
 * installation appears or changes. A Project connected meanwhile, or one a person disconnected, is left as it is. The
 * connection goes through the repository writer, which confirms it with GitHub before it is saved.
 */
export async function connectByRemote(env: Env, now: number, scope: { projectId: string; name: string } | 'all'): Promise<RemoteConnection[]> {
  const candidates = scope === 'all'
    ? groupByProject(await unconnectedRemotes(env.db, GITHUB_HOST, REMOTES_PER_PASS))
    : await projectRepositories(env).disconnected(scope.projectId) === null
      ? [{ projectId: scope.projectId, project: scope.name, remotes: await projectRemotes(env.db, scope.projectId) }]
      : [];
  const eligible = candidates.filter((candidate) => candidate.remotes.some((remote) => githubFullName(remote) !== null));
  if (eligible.length === 0) return [];
  const found = await readableRepositories(env, now);
  const writer = projectRepositories(env);
  const connected: RemoteConnection[] = [];
  for (const candidate of eligible) {
    const match = matchOf(candidate.remotes, found);
    if (match.state !== 'readable') continue;
    try {
      await writer.saveByRemote(candidate.projectId, { installationId: match.installationId, repositoryId: match.repositoryId, branch: match.defaultBranch, revision: null }, now);
      connected.push({ projectId: candidate.projectId, project: candidate.project, fullName: match.fullName });
    } catch (error) {
      // A Project connected or disconnected meanwhile, or a repository GitHub refuses now, leaves the others to connect;
      // a rate limit stops the pass.
      if (error instanceof GitHubAccessRefused && error.failure === 'rate_limited') throw error;
      if (!(error instanceof RepositoryConflictError) && !(error instanceof RepositoryDisconnectedError) && !(error instanceof GitHubAccessRefused)) throw error;
    }
  }
  return connected;
}

function groupByProject(rows: ReadonlyArray<{ projectId: string; name: string; remote: string }>) {
  const byProject = new Map<string, { projectId: string; project: string; remotes: string[] }>();
  for (const row of rows) {
    const entry = byProject.get(row.projectId) ?? { projectId: row.projectId, project: row.name, remotes: [] };
    entry.remotes.push(row.remote);
    byProject.set(row.projectId, entry);
  }
  return [...byProject.values()];
}
