import type { GitHubAppSetup } from '@goondocks/myco-shared/github-app-setup';
import { connectedProjects } from '../db/github-app/project-repositories.js';
import type { ServerEnv } from './adapters.js';
import { GitHubAccessRefused, githubAppProjects, githubAppStatus } from './github-app.js';

/** At most this many connected Projects are tried, in turn, for one whose repository the App can read now. */
const READ_PROBES = 3;

/**
 * Every live fact the setup checklist is derived from, asked of GitHub on an admin's check: the App's identity from its
 * key, its installations, and whether a connected Project's repository can be read now. Nothing is stored.
 */
export async function githubAppSetup(env: Pick<ServerEnv, 'db' | 'secrets' | 'outbound' | 'platform' | 'origin'>, now: number): Promise<GitHubAppSetup> {
  const clientId = env.secrets.GITHUB_CLIENT_ID && env.secrets.GITHUB_CLIENT_SECRET ? env.secrets.GITHUB_CLIENT_ID : null;
  const key = await githubAppStatus(env, now);
  const keyWorks = key.state === 'ready' || key.state === 'permissions_missing';
  const projects = githubAppProjects(env, () => now);
  const refused = (error: unknown): string => { if (error instanceof GitHubAccessRefused) return error.message; throw error; };
  let installations: GitHubAppSetup['installations'] = key.state === 'rate_limited' ? { error: key.reason } : null;
  if (keyWorks) {
    try { const page = await projects.installations(1); installations = { list: page.installations, more: page.more }; }
    catch (error) { installations = { error: refused(error) }; }
  }
  const connected = await connectedProjects(env.db, READ_PROBES);
  let repository: GitHubAppSetup['repository'] = null;
  if (keyWorks && connected.projects.length > 0) {
    const failed: Array<{ project: string; error: string }> = [];
    for (const project of connected.projects) {
      try {
        repository = { project: project.name, fullName: (await projects.verify(project.installationId, project.repositoryId)).fullName };
        break;
      } catch (error) { failed.push({ project: project.name, error: refused(error) }); }
    }
    repository ??= { failed, unchecked: connected.total - failed.length };
  }
  return {
    target: env.platform.name === 'cloudflare' ? 'cloudflare' : 'local', origin: env.origin ?? null, clientId,
    app: keyWorks ? { slug: key.app.slug, name: key.app.name, owner: key.app.owner } : null,
    key, installations, projects: connected.live, connectedProjects: connected.total, repository,
  };
}
