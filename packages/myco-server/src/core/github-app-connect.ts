import type { RemoteConnection, RemoteMatch } from '@goondocks/myco-shared/github-app-setup';
import { automaticCandidates, remoteBindings, type RemoteBinding } from '../db/github-app/project-repositories.js';
import { whileBound, type BoundRemote } from '../db/storage/project-remotes.js';
import { emit } from '../telemetry.js';
import type { OutboundFetch, ServerEnv } from './adapters.js';
import { GitHubAccessRefused, githubAppConfigured, githubAppProjects, OWNER_NAME } from './github-app.js';
import {
  projectRepositories, RepositoryConflictError, RepositoryDisconnectedError, RepositoryNeedsAdministratorError, type RepositoryConnection,
} from './repositories.js';

const GITHUB_HOST = 'github.com';
/** GitHub requests one pass makes at most: well under the 50 outbound requests a Worker request may make on the free plan. */
export const GITHUB_REQUESTS_PER_PASS = 40;
/** The App's identity, asked once per pass, at the first lookup that needs it. */
const REQUESTS_PER_PASS_START = 1;
/** One remote's lookup: the installation that reads it (and a rename's redirect), that installation again, a token, the repository (and its redirect), the token's revocation. */
const REQUESTS_PER_REMOTE = 7;
/** One save: the App's identity, the installation, a token, the repository, the token's revocation. */
const REQUESTS_PER_SAVE = 5;
/** The GitHub remotes of one Project checked at once, so that one Project's lookups and save fit in one pass. */
export const MAX_GITHUB_REMOTES = Math.floor((GITHUB_REQUESTS_PER_PASS - REQUESTS_PER_PASS_START - REQUESTS_PER_SAVE) / REQUESTS_PER_REMOTE);
/** Projects read from storage for one pass; the pass ends sooner when its GitHub requests run out. */
const PROJECTS_PER_READ = 20;

type Env = Pick<ServerEnv, 'db' | 'secrets' | 'outbound'>;
type Capability = ReturnType<typeof githubAppProjects>;

/** The `owner/repo` a stored GitHub remote names, as the remote spells it; null for a remote on another host or of another shape. */
export function githubFullName(remote: string): string | null {
  if (!remote.startsWith(`${GITHUB_HOST}/`)) return null;
  const path = remote.slice(GITHUB_HOST.length + 1);
  return OWNER_NAME.test(path) ? path : null;
}

/** The environment with its outbound requests counted. */
function metered(env: Env): { env: Env; used: () => number } {
  let used = 0;
  const outbound: OutboundFetch = (input, init) => { used += 1; return env.outbound(input, init); };
  return { env: { ...env, outbound }, used: () => used };
}

/**
 * What a Project's remotes name on GitHub now, decided over every GitHub remote it has: GitHub answers each name with
 * the one installation of this App that reads it and the repository it names now, renamed or not. Exactly one
 * repository is readable, or the answer says why not; it is never decided on part of the remotes.
 */
async function matchOf(capability: Capability, bindings: readonly RemoteBinding[]): Promise<RemoteMatch> {
  const named = bindings.flatMap((binding) => { const fullName = githubFullName(binding.remote); return fullName === null ? [] : [{ ...binding, fullName }]; });
  if (named.length === 0) return { state: 'no_github_remote', remotes: bindings.map((binding) => binding.remote) };
  if (named.length > MAX_GITHUB_REMOTES) return { state: 'too_many_remotes', remotes: named.map((binding) => binding.remote), limit: MAX_GITHUB_REMOTES };
  const found = new Map<number, { installationId: number; repository: { id: number; fullName: string; defaultBranch: string }; bindings: RemoteBinding[] }>();
  for (const binding of named) {
    const located = await capability.locate(binding.fullName);
    if (located.state !== 'readable') continue;
    const hit = found.get(located.repository.id) ?? { installationId: located.installationId, repository: located.repository, bindings: [] };
    hit.bindings.push(binding);
    found.set(located.repository.id, hit);
  }
  if (found.size > 1) return { state: 'ambiguous', fullNames: [...found.values()].map((hit) => hit.repository.fullName) };
  const [hit] = found.values();
  if (hit === undefined) return { state: 'unreadable', remotes: named.map((binding) => binding.remote) };
  const binding = hit.bindings.find((one) => one.automatic) ?? hit.bindings[0]!;
  return { state: 'readable', remote: binding.remote, installationId: hit.installationId, repositoryId: hit.repository.id,
    fullName: hit.repository.fullName, defaultBranch: hit.repository.defaultBranch, automatic: binding.automatic };
}

/** Why a Project with no repository is or is not connected by its remotes, read live from GitHub. Nothing is written. */
export async function remoteMatch(env: Env, now: number, projectId: string): Promise<RemoteMatch> {
  return matchOf(githubAppProjects(env, () => now), await remoteBindings(env.db, projectId));
}

/**
 * Connects Projects to the one repository their remotes name, with no person choosing, only where that grants nothing
 * new: the remote naming it was bound by an administrator in good standing, who could connect it by hand. A Project
 * connected or disconnected by a person meanwhile, archived, or joined from another remote meanwhile is left as it is. Either one Project, as its first GitHub remote is
 * bound, or the next Projects in id order after `after`, as many as one request's GitHub requests allow; `next` is
 * where the following pass starts, null once every Project was considered. The repository writer confirms each
 * connection with GitHub, under the name GitHub answered here, before it is saved.
 */
export async function connectByRemote(env: Env, now: number, scope: { projectId: string } | { after: string }): Promise<{ connected: RemoteConnection[]; next: string | null }> {
  if (!githubAppConfigured(env)) return { connected: [], next: null };
  const candidates = await automaticCandidates(env.db, 'after' in scope ? scope.after : '', PROJECTS_PER_READ, 'projectId' in scope ? scope.projectId : null);
  const meter = metered(env);
  const capability = githubAppProjects(meter.env, () => now);
  const writer = projectRepositories(meter.env);
  const connected: RemoteConnection[] = [];
  for (const [index, candidate] of candidates.entries()) {
    const bindings = await remoteBindings(env.db, candidate.projectId);
    const remotes = Math.min(bindings.filter((binding) => githubFullName(binding.remote) !== null).length, MAX_GITHUB_REMOTES);
    if (index > 0 && meter.used() + REQUESTS_PER_PASS_START + remotes * REQUESTS_PER_REMOTE + REQUESTS_PER_SAVE > GITHUB_REQUESTS_PER_PASS) {
      return { connected, next: candidates[index - 1]!.projectId };
    }
    try {
      const match = await matchOf(capability, bindings);
      if (match.state !== 'readable' || !match.automatic) continue;
      await writer.saveByRemote(candidate.projectId, match.remote, bindings.map((binding) => binding.remote),
        { installationId: match.installationId, repositoryId: match.repositoryId, branch: match.defaultBranch, revision: null, fullName: match.fullName }, now);
      connected.push({ projectId: candidate.projectId, project: candidate.name, fullName: match.fullName, remote: match.remote });
    } catch (error) {
      // A rate limit stops the pass. A Project changed meanwhile, or one GitHub refuses now, leaves the others to connect.
      if (error instanceof GitHubAccessRefused && error.failure === 'rate_limited') throw error;
      if (!(error instanceof GitHubAccessRefused || error instanceof RepositoryConflictError || error instanceof RepositoryDisconnectedError
        || error instanceof RepositoryNeedsAdministratorError)) throw error;
    }
  }
  return { connected, next: candidates.length === PROJECTS_PER_READ && 'after' in scope ? candidates.at(-1)!.projectId : null };
}

/**
 * Once the response is sent, connects the Project a GitHub remote was just bound to, when its binder may cause that and
 * the remote is still bound as that request bound it. The store carries the authority of the request that bound it.
 * Nothing is kept when GitHub refuses or cannot be asked, or the binder's authority changed. A repository that joins
 * later does not ask again, since the remote is already bound: an administrator's next visit to Settings → Repositories runs the pass.
 */
export function connectAfterBinding(env: ServerEnv, binding: BoundRemote, clock: () => number): void {
  if (!githubAppConfigured(env)) return;
  const { projectId } = binding;
  env.afterResponse(async () => {
    try { await connectByRemote({ ...env, db: whileBound(env.db, binding) }, clock(), { projectId }); }
    catch (error) { emit({ kind: 'github_remote_connect_failed', projectId, failure: error instanceof GitHubAccessRefused ? error.failure : 'error' }); }
  });
}

/**
 * A person connects a Project to the one repository its remotes name, whoever bound them, as GitHub answers now.
 * Nothing is written unless exactly one repository is readable.
 */
export async function connectByPerson(env: Env, now: number, projectId: string, actor: string): Promise<{ match: RemoteMatch; repository: RepositoryConnection | null }> {
  const match = await remoteMatch(env, now, projectId);
  if (match.state !== 'readable') return { match, repository: null };
  const repository = await projectRepositories(env).save(projectId,
    { installationId: match.installationId, repositoryId: match.repositoryId, branch: match.defaultBranch, revision: null, fullName: match.fullName }, actor, now);
  return { match, repository };
}
