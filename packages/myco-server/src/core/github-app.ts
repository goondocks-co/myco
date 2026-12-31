import { withDeadline } from './deadline.js';
import { GITHUB_ACCESS_FAILURES, type GitHubAccessFailure } from '@goondocks/myco-shared/repository';
import { GITHUB_TOKEN_PERMISSIONS, githubAppAccess, gitHubAppPermissionIssues, type GitHubAppIdentity, type GitHubAppOwner, type GitHubAppStatus, type GitHubTokenPurpose } from '@goondocks/myco-shared/github-app';
import type { InstalledAnswer } from '@goondocks/myco-shared/github-app-setup';
import { GITHUB_API_ORIGIN, GitHubAppError, githubApi, rateLimitOf, revokeInstallationToken } from '@goondocks/myco-shared/github-api';
import { approveAccount, approvedAccount, approvedAccounts, withdrawAccount, type ApprovedAccount } from '../db/github-app/accounts.js';
import type { ServerEnv } from './adapters.js';
import { emit } from '../telemetry.js';

/**
 * The Deployment's GitHub App, as Project repository access uses it.
 *
 * **An installation is usable only for a trusted account.** The App is public so that anyone can sign in through
 * it, so anyone can also install it. Only an installation whose GitHub account id is the App's owner's, as GitHub
 * states both ids now, or is on this Deployment's approved list, is offered, saved or minted for, and the account is
 * re-read from GitHub at each of those moments.
 *
 * **Tokens are narrow and short.** Every token names one purpose's read permissions and, outside discovery, exactly one
 * repository by its numeric id. A token is never stored or logged.
 *
 * **Every token has one owner on every exit.** A token exists only inside `withToken`'s scope, from the moment GitHub's
 * answer carries it: the scope revokes it on any exit unless the work returns it as a `HandedOver` answer, whose
 * receiver then owns revoking it.
 *
 * **Revocation is attempted, and confirmed only when GitHub accepts it.** A token can stay usable until it expires, at
 * most the hour GitHub gives it, when: a request deadline cut GitHub's answer before the token reached the Deployment;
 * the platform failed to send a handed-over answer; a runner stopped waiting for an answer that did not finish, or
 * could not be read, within its cleanup allowance; GitHub refused or did not answer the one revoke attempt (logged,
 * never retried); or the process holding the token stopped. The first three belong to this hand-over protocol, which
 * keeps no record of an issued token on either side. Checkout and release tokens read one repository; discovery's
 * token reads metadata only, for the repositories its installation was given.
 */

export class GitHubAccessRefused extends Error {
  constructor(readonly failure: GitHubAccessFailure) { super(GITHUB_ACCESS_FAILURES[failure]); }
}

export type InstallationAccount = GitHubAppOwner;
/** One page of the App's installations, whether GitHub holds another after it, and the App they install. */
export interface InstallationsPage { installations: InstallationView[]; accounts: ApprovedAccount[]; page: number; more: boolean; app: { slug: string; name: string; owner: GitHubAppOwner | null } }
export interface InstallationView {
  installationId: number;
  account: InstallationAccount;
  /** Its repositories are used: the account owns the App, or this Deployment approved it. */
  approved: boolean;
  /** The account owns the App, as GitHub states both ids; it needs no approval. */
  owner: boolean;
  suspended: boolean;
}
export interface RepositoryChoice { id: number; fullName: string; defaultBranch: string; private: boolean }
/** A repository GitHub confirmed through an approved installation. */
export interface VerifiedRepository { id: number; fullName: string; url: string }
export interface IssuedToken { token: string; expiresAt: number; repository: VerifiedRepository }

/** A complete answer carrying a token, whose receiver now owns revoking it. */
export class HandedOver<T> {
  constructor(readonly value: T) {}
}

/** Up to this many installations, and repositories per page, are read in one request; GitHub's own page ceiling. */
const GITHUB_PAGE_SIZE = 100;
/** The last page of installations or of one installation's repositories an admin can ask for. */
export const MAX_REPOSITORY_PAGE = 100;
/** GitHub's `owner/repo`; a managed user's login carries an underscore. A repository named only with dots is refused: a URL parser rewrites it into another path. */
export const OWNER_NAME = /^[A-Za-z0-9_-]{1,100}\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** Local readiness: the App key and sign-in client id are configured. GitHub is not asked. */
export const githubAppConfigured = (env: Pick<ServerEnv, 'secrets'>): boolean =>
  Boolean(env.secrets.GITHUB_APP_PRIVATE_KEY) && Boolean(env.secrets.GITHUB_CLIENT_ID);

/** Explicit admin refresh, with no persisted identity or token. */
export async function githubAppStatus(env: Pick<ServerEnv, 'secrets' | 'outbound'>, now: number): Promise<GitHubAppStatus> {
  const privateKey = env.secrets.GITHUB_APP_PRIVATE_KEY;
  if (!privateKey) return { state: 'key_absent' };
  const clientId = env.secrets.GITHUB_CLIENT_ID;
  if (!clientId) return { state: 'unavailable', reason: 'GitHub sign-in is not configured. Run myco server github-app first.' };
  try {
    const app = await githubAppAccess({ privateKey, clientId, fetchImpl: env.outbound, now: () => now }).identity();
    const missing = gitHubAppPermissionIssues(app);
    return { state: missing.length === 0 ? 'ready' : 'permissions_missing', app, missing };
  } catch (error) {
    if (error instanceof GitHubAppError) return { state: error.rateLimited ? 'rate_limited' : 'unavailable', reason: error.message };
    throw error;
  }
}

const NEXT = 'Check again later.';
/** How long one read or revocation with an installation token may take at GitHub. */
const GITHUB_REQUEST_TIMEOUT_MS = 10_000;
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const positiveId = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;

/** A refused GitHub answer, named. */
async function refusalOf(response: Response, notFound: GitHubAccessFailure): Promise<GitHubAccessRefused> {
  if (await rateLimitOf(response) !== null) return new GitHubAccessRefused('rate_limited');
  if (response.status === 404) return new GitHubAccessRefused(notFound);
  // A validation refusal names no cause Myco can rely on; it is never read as a repository leaving the installation.
  if (response.status === 422) return new GitHubAccessRefused('access_refused');
  return new GitHubAccessRefused('github_unavailable');
}

async function bodyOf(response: Response): Promise<unknown> {
  try { return await response.json(); } catch { throw new GitHubAccessRefused('github_unavailable'); }
}

/** https://docs.github.com/en/rest/apps/apps#get-an-installation-for-the-authenticated-app */
function installationOf(value: unknown): { installationId: number; account: InstallationAccount; suspended: boolean; permissions: Record<string, unknown> } {
  const account = isRecord(value) ? value.account : null;
  if (!isRecord(value) || !positiveId(value.id) || !isRecord(account) || !positiveId(account.id) || typeof account.login !== 'string'
    || (account.type !== 'User' && account.type !== 'Organization')) throw new GitHubAccessRefused('github_unavailable');
  return { installationId: value.id, account: { id: account.id, login: account.login, type: account.type }, suspended: value.suspended_at != null,
    permissions: isRecord(value.permissions) ? value.permissions : {} };
}

/** Whether an installation's account owns the App, decided by GitHub's numeric ids for both, never by name. */
const ownsApp = (identity: Pick<GitHubAppIdentity, 'owner'>, account: InstallationAccount): boolean => identity.owner !== null && identity.owner.id === account.id;

/** https://docs.github.com/en/rest/apps/installations#list-repositories-accessible-to-the-app-installation */
function repositoryOf(value: unknown): RepositoryChoice {
  if (!isRecord(value) || !positiveId(value.id) || typeof value.full_name !== 'string' || !OWNER_NAME.test(value.full_name)
    || typeof value.default_branch !== 'string') throw new GitHubAccessRefused('github_unavailable');
  return { id: value.id, fullName: value.full_name, defaultBranch: value.default_branch, private: value.private === true };
}

const verified = (repository: { id: number; fullName: string }): VerifiedRepository =>
  ({ id: repository.id, fullName: repository.fullName, url: `https://github.com/${repository.fullName}` });

/**
 * The App capability for one request. Its operations take ids from storage or from an admin's choice, and check each
 * one with GitHub before any token names it.
 */
export function githubAppProjects(env: Pick<ServerEnv, 'db' | 'secrets' | 'outbound'>, now: () => number = Date.now) {
  const app = () => {
    const privateKey = env.secrets.GITHUB_APP_PRIVATE_KEY;
    const clientId = env.secrets.GITHUB_CLIENT_ID;
    if (!privateKey || !clientId) throw new GitHubAccessRefused('app_not_configured');
    return githubAppAccess({ privateKey, clientId, fetchImpl: env.outbound, now });
  };
  // The App's identity is asked of GitHub once per capability: one request reads one owner.
  let answeredIdentity: Promise<GitHubAppIdentity> | null = null;
  const identity = (): Promise<GitHubAppIdentity> => {
    answeredIdentity ??= (async () => {
      try { return await app().identity(); }
      catch (error) { if (error instanceof GitHubAppError) throw new GitHubAccessRefused(error.rateLimited ? 'rate_limited' : 'github_unavailable'); throw error; }
    })();
    answeredIdentity.catch(() => { answeredIdentity = null; });
    return answeredIdentity;
  };
  const asApp = async (path: string, init: { method?: string; body?: unknown } = {}) => {
    try { return await app().app(path, { ...init, next: NEXT }); }
    catch (error) { if (error instanceof GitHubAppError) throw new GitHubAccessRefused('github_unavailable'); throw error; }
  };
  /** What `read` makes of the paths it asks for with an installation's token. One limit holds for the requests and their answers' bodies. */
  const asInstallation = <T>(token: string, read: (get: (path: string) => Promise<Response>) => Promise<T>): Promise<T> =>
    withDeadline(GITHUB_REQUEST_TIMEOUT_MS, (signal) => read(async (path) => {
      try { return await githubApi(env.outbound, path, { bearer: token, signal, next: NEXT }); }
      catch (error) { if (error instanceof GitHubAppError) throw new GitHubAccessRefused('github_unavailable'); throw error; }
    }));

  /** The installation as GitHub answers now, or null when GitHub holds no installation of this App by that id. */
  const installationNow = async (installationId: number) => {
    const response = await asApp(`/app/installations/${installationId}`);
    if (response.status === 404 && await rateLimitOf(response) === null) return null;
    if (response.status !== 200) throw await refusalOf(response, 'installation_unavailable');
    const installation = installationOf(await bodyOf(response));
    if (installation.installationId !== installationId) throw new GitHubAccessRefused('github_unavailable');
    return installation;
  };

  /** Whether an account's installations are used: approved here, or the owner of the App as GitHub states it now. */
  const trusted = async (account: InstallationAccount): Promise<boolean> =>
    await approvedAccount(env.db, account.id) !== null || ownsApp(await identity(), account);

  /** The installation as GitHub answers now, refused unless its account is trusted here and it is not suspended. */
  const approvedInstallation = async (installationId: number) => {
    const installation = await installationNow(installationId);
    if (installation === null) throw new GitHubAccessRefused('installation_unavailable');
    if (!await trusted(installation.account)) throw new GitHubAccessRefused('account_not_approved');
    if (installation.suspended) throw new GitHubAccessRefused('installation_unavailable');
    return installation;
  };

  const revoke = async (token: string, purpose: GitHubTokenPurpose) => {
    if (!await withDeadline(GITHUB_REQUEST_TIMEOUT_MS, (signal) => revokeInstallationToken(env.outbound, token, signal))) emit({ kind: 'github_token_revoke_failed', purpose });
  };

  /**
   * Runs `work` with a token for one purpose, on an installation re-read and approved at this moment, whose grant
   * covers the purpose. With a repository, the token names exactly that one, and GitHub must confirm the same id.
   * The token is revoked on every exit from this scope, its own validation included, unless `work` hands it over.
   * https://docs.github.com/en/rest/apps/apps#create-an-installation-access-token-for-an-app
   */
  const scoped = async <T>(installationId: number, purpose: GitHubTokenPurpose, repositoryId: number | undefined,
    work: (issued: { token: string; expiresAt: number; repository: VerifiedRepository | null }) => Promise<T | HandedOver<T>>): Promise<T | HandedOver<T>> => {
    const installation = await approvedInstallation(installationId);
    const requested = GITHUB_TOKEN_PERMISSIONS[purpose];
    if (Object.keys(requested).some(permission => installation.permissions[permission] !== 'read')) throw new GitHubAccessRefused('permissions_missing');
    const response = await asApp(`/app/installations/${installationId}/access_tokens`, {
      method: 'POST', body: { permissions: requested, ...(repositoryId === undefined ? {} : { repository_ids: [repositoryId] }) },
    });
    if (response.status !== 201) throw await refusalOf(response, 'installation_unavailable');
    const body = await bodyOf(response);
    if (!isRecord(body) || typeof body.token !== 'string' || body.token === '') throw new GitHubAccessRefused('github_unavailable');
    const token = body.token;
    let handedOver = false;
    try {
      const expiresAt = typeof body.expires_at === 'string' ? Date.parse(body.expires_at) : Number.NaN;
      if (!Number.isFinite(expiresAt)) throw new GitHubAccessRefused('github_unavailable');
      const granted = isRecord(body.permissions) ? body.permissions : {};
      if (Object.keys(requested).some(permission => granted[permission] !== 'read')) throw new GitHubAccessRefused('permissions_missing');
      let repository: VerifiedRepository | null = null;
      if (repositoryId !== undefined) {
        let named = Array.isArray(body.repositories) ? body.repositories : null;
        if (named === null) {
          // GitHub's answer lists the repositories only conditionally; the token itself is then asked which one it reads.
          named = [await asInstallation(token, async (get) => {
            const read = await get(`/repositories/${repositoryId}`);
            if (read.status !== 200) throw await refusalOf(read, 'repository_not_granted');
            return bodyOf(read);
          })];
        }
        const repositories = named.map(repositoryOf);
        if (repositories.length !== 1 || repositories[0]!.id !== repositoryId) throw new GitHubAccessRefused('repository_not_granted');
        repository = verified(repositories[0]!);
      }
      const result = await work({ token, expiresAt, repository });
      handedOver = result instanceof HandedOver;
      return result;
    } finally {
      if (!handedOver) await revoke(token, purpose);
    }
  };
  /**
   * Follows one redirect GitHub answers for a renamed repository: only to `/repositories/{id}` paths on GitHub's API
   * origin, as GitHub states the repository's id there. https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api#follow-redirects
   */
  const redirected = (response: Response, to: 'installation' | 'repository'): string | null => {
    if (![301, 302, 307, 308].includes(response.status)) return null;
    let location: URL;
    try { location = new URL(response.headers.get('location') ?? '', GITHUB_API_ORIGIN); } catch { throw new GitHubAccessRefused('github_unavailable'); }
    const shape = to === 'installation' ? /^\/repositories\/\d+\/installation$/ : /^\/repositories\/\d+$/;
    if (location.origin !== GITHUB_API_ORIGIN || !shape.test(location.pathname)) throw new GitHubAccessRefused('github_unavailable');
    return location.pathname;
  };
  const used = async <T>(result: Promise<T | HandedOver<T>>): Promise<T> => {
    const value = await result;
    if (value instanceof HandedOver) throw new Error('a token used inside the Deployment is never handed over');
    return value;
  };

  return {
    /**
     * One page of the App's installations, with each account's approval here, and the App's slug and owner, which name
     * its install page. Admin refresh only. The next page is asked for by number on the fixed origin; GitHub's own link
     * only says whether one exists. https://docs.github.com/en/rest/apps/apps#list-installations-for-the-authenticated-app
     */
    async installations(page = 1): Promise<InstallationsPage> {
      const answered = await identity();
      const response = await asApp(`/app/installations?per_page=${GITHUB_PAGE_SIZE}&page=${page}`);
      if (response.status !== 200) throw await refusalOf(response, 'github_unavailable');
      const body = await bodyOf(response);
      if (!Array.isArray(body)) throw new GitHubAccessRefused('github_unavailable');
      const accounts = await approvedAccounts(env.db);
      const approved = new Set(accounts.map(account => account.accountId));
      return {
        installations: body.map(installationOf).map(({ installationId, account, suspended }) => {
          const owner = ownsApp(answered, account);
          return { installationId, account, suspended, owner, approved: owner || approved.has(account.id) };
        }),
        accounts, page, more: /rel="next"/.test(response.headers.get('link') ?? '') && page < MAX_REPOSITORY_PAGE,
        app: { slug: answered.slug, name: answered.name, owner: answered.owner },
      };
    },
    /** Approves the account that holds `installationId`, as GitHub names it now; the request names only the installation. */
    async approve(installationId: number, actor: string, at: number): Promise<ApprovedAccount> {
      const response = await asApp(`/app/installations/${installationId}`);
      if (response.status !== 200) throw await refusalOf(response, 'installation_unavailable');
      const { account } = installationOf(await bodyOf(response));
      return approveAccount(env.db, { accountId: account.id, login: account.login, type: account.type }, actor, at);
    },
    withdraw: (accountId: number) => withdrawAccount(env.db, accountId),
    /**
     * The repository GitHub names `fullName` now, found through the one installation of this App that reads it: GitHub
     * answers which installation that is, and a usable one (trusted here, not suspended) is asked for the repository's
     * id, current full name and default branch with a metadata token that never leaves here. A renamed repository is
     * answered under its current name. 'absent' when no installation of this App reads it, or none usable here does.
     * https://docs.github.com/en/rest/apps/apps#get-a-repository-installation-for-the-authenticated-app
     */
    async locate(fullName: string): Promise<{ state: 'readable'; installationId: number; repository: RepositoryChoice } | { state: 'absent' }> {
      if (!OWNER_NAME.test(fullName)) return { state: 'absent' };
      let response = await asApp(`/repos/${fullName}/installation`);
      const moved = redirected(response, 'installation');
      if (moved !== null) response = await asApp(moved);
      if (response.status === 404 && await rateLimitOf(response) === null) return { state: 'absent' };
      if (response.status !== 200) throw await refusalOf(response, 'github_unavailable');
      const installation = installationOf(await bodyOf(response));
      if (installation.suspended || !await trusted(installation.account)) return { state: 'absent' };
      const repositoryPath = moved === null ? `/repos/${fullName}` : moved.replace(/\/installation$/, '');
      return used(scoped(installation.installationId, 'discovery', undefined, ({ token }) => asInstallation(token, async (get) => {
        let read = await get(repositoryPath);
        const renamed = redirected(read, 'repository');
        if (renamed !== null) read = await get(renamed);
        if (read.status === 404 && await rateLimitOf(read) === null) return { state: 'absent' as const };
        if (read.status !== 200) throw await refusalOf(read, 'github_unavailable');
        return { state: 'readable' as const, installationId: installation.installationId, repository: repositoryOf(await bodyOf(read)) };
      })));
    },
    /** One page of an approved installation's repositories, read with a metadata-only token that never leaves here. */
    repositories: (installationId: number, page: number): Promise<{ repositories: RepositoryChoice[]; more: boolean }> =>
      used(scoped(installationId, 'discovery', undefined, ({ token }) => asInstallation(token, async (get) => {
        const response = await get(`/installation/repositories?per_page=${GITHUB_PAGE_SIZE}&page=${page}`);
        if (response.status !== 200) throw await refusalOf(response, 'installation_unavailable');
        const body = await bodyOf(response);
        if (!isRecord(body) || !Array.isArray(body.repositories) || !Number.isSafeInteger(body.total_count)) throw new GitHubAccessRefused('github_unavailable');
        return { repositories: body.repositories.map(repositoryOf), more: page * GITHUB_PAGE_SIZE < Number(body.total_count) && page < MAX_REPOSITORY_PAGE };
      }))),
    /** Confirms an admin's choice before it is saved: an approved installation, granting reads on exactly this repository. */
    verify: (installationId: number, repositoryId: number): Promise<VerifiedRepository> =>
      used(scoped(installationId, 'checkout', repositoryId, async ({ repository }) => repository!)),
    /**
     * Runs `work` with a token for a stored connection's one repository. The token is revoked when `work` ends, however
     * it ends, unless `work` returns a complete answer as `HandedOver`, whose receiver then owns revoking it.
     */
    withToken: <T>(connection: { installationId: number; repositoryId: number }, purpose: Exclude<GitHubTokenPurpose, 'discovery'>,
      work: (issued: IssuedToken) => Promise<T | HandedOver<T>>): Promise<T | HandedOver<T>> =>
      scoped(connection.installationId, purpose, connection.repositoryId, (issued) => work({ ...issued, repository: issued.repository! })),
    /** Ends a token a `HandedOver` receiver could not deliver. */
    revoke,
  };
}

/**
 * The page GitHub returns a person to after they install the App or change its repositories: GitHub's answer for the
 * installation it named, read with the App's key alone. It reads no storage and writes nothing: anyone can open the
 * address with any number, so it can only repeat what GitHub states.
 * https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/about-the-setup-url
 */
export function githubInstallationReader(env: Pick<ServerEnv, 'secrets' | 'outbound'>, now: () => number) {
  return async (installationId: number): Promise<InstalledAnswer> => {
    const privateKey = env.secrets.GITHUB_APP_PRIVATE_KEY;
    const clientId = env.secrets.GITHUB_CLIENT_ID;
    if (!privateKey || !clientId) return { state: 'unavailable', reason: 'This server does not hold the App’s key yet.' };
    const access = githubAppAccess({ privateKey, clientId, fetchImpl: env.outbound, now });
    try {
      const identity = await access.identity();
      const response = await access.app(`/app/installations/${installationId}`, { next: NEXT });
      if (response.status === 404 && await rateLimitOf(response) === null) return { state: 'unknown' };
      if (response.status !== 200) return { state: 'unavailable', reason: (await refusalOf(response, 'installation_unavailable')).message };
      const installation = installationOf(await bodyOf(response));
      if (installation.installationId !== installationId) return { state: 'unknown' };
      return { state: 'installed', app: { slug: identity.slug, name: identity.name, owner: identity.owner }, suspended: installation.suspended };
    } catch (error) {
      if (error instanceof GitHubAppError || error instanceof GitHubAccessRefused) return { state: 'unavailable', reason: error.message };
      throw error;
    }
  };
}
