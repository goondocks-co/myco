import { projectRepositoryListing, remotesForAdministrator } from '../db/github-app/project-repositories.js';
import type { ServerEnv } from './adapters.js';
import { GitHubAccessRefused, githubAppProjects } from './github-app.js';
import { connectByRemote } from './github-app-connect.js';
import { githubAppSetup } from './github-app-setup.js';

/** A verified administrator, and what GitHub access is asked with. The App's key and its tokens stay inside their owner. */
interface RepositoryAdministrator {
  env: Pick<ServerEnv, 'db' | 'secrets' | 'outbound' | 'platform' | 'origin'>;
  memberId: string;
  now: number;
}

/** GitHub's answer, or the named reason Myco could not use it. Any other error is the request's own. */
export type GitHubAnswer<T> = { answer: T } | { refused: GitHubAccessRefused };
async function asked<T>(work: () => Promise<T>): Promise<GitHubAnswer<T>> {
  try { return { answer: await work() }; }
  catch (error) { if (error instanceof GitHubAccessRefused) return { refused: error }; throw error; }
}

/** Up to this many remotes are listed for an administrator in one answer. */
const REMOTES_FOR_ADMINISTRATOR = 100;

/** What an administrator asks of the GitHub App and the repositories it connects. Each hands off to the one owner of that fact. */
export const repositoryAdministration = {
  /** The live facts the dashboard's setup checklist is derived from, asked of GitHub on an admin's check. */
  appSetup: ({ env, now }: RepositoryAdministrator) => githubAppSetup(env, now),

  /** One page of the App's installations and which accounts this server approved: asked of GitHub on an admin's refresh. */
  installations: ({ env, now }: RepositoryAdministrator, page: number) => asked(() => githubAppProjects(env, () => now).installations(page)),

  /** One page of an approved installation's repositories. */
  installationRepositories: ({ env, now }: RepositoryAdministrator, { installationId, page }: { installationId: number; page: number }) =>
    asked(() => githubAppProjects(env, () => now).repositories(installationId, page)),

  /** One page of live Projects' connected repositories, in Project id order, from storage alone. */
  connectedRepositories: ({ env }: RepositoryAdministrator, { cursor, limit }: { cursor: string; limit: number }) => projectRepositoryListing(env.db, cursor, limit),

  /** One pass over the Projects an administrator joined, connecting each to the one repository its remotes name as GitHub answers now. */
  connect: ({ env, now }: RepositoryAdministrator, after: string) => asked(() => connectByRemote(env, now, { after })),

  /**
   * GitHub remotes no administrator bound, of live Projects with no repository, so Myco never connects a Project by
   * them, each with its Project and the member it came from. Read from storage alone, in remote order after `after`.
   */
  async remoteProjects({ env }: RepositoryAdministrator, after: string) {
    const rows = await remotesForAdministrator(env.db, after, REMOTES_FOR_ADMINISTRATOR + 1);
    const remotes = rows.slice(0, REMOTES_FOR_ADMINISTRATOR);
    return { remotes, next: rows.length > REMOTES_FOR_ADMINISTRATOR ? remotes.at(-1)!.remote : null };
  },

  /**
   * Approves the GitHub account that holds an installation; GitHub names the account, never the request. Its
   * installation is then usable, so Projects whose remote it reads are connected; when that cannot be asked of GitHub
   * now, the approval stands and `notConnected` says why.
   */
  async approveAccount({ env, memberId, now }: RepositoryAdministrator, installationId: number) {
    const approved = await asked(() => githubAppProjects(env, () => now).approve(installationId, memberId, now));
    if ('refused' in approved) return approved;
    const passed = await asked(() => connectByRemote(env, now, { after: '' }));
    return { answer: { account: approved.answer, ...('refused' in passed ? { connected: [], next: null, notConnected: passed.refused.message } : passed.answer) } };
  },

  /** Withdraws an account's approval; its installations are no longer offered, saved or minted for. */
  withdrawAccount: ({ env }: RepositoryAdministrator, accountId: number) => githubAppProjects(env).withdraw(accountId),
};
