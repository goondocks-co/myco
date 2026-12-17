import { administerRepositories } from '../auth/operation-handler.js';
import { GitHubAccessRefused, MAX_REPOSITORY_PAGE } from '../core/github-app.js';
import type { GitHubAnswer } from '../core/repository-administration.js';
import { badRequest, ok } from './scope.js';

const NO_STORE = { 'cache-control': 'no-store' };
const unstored = (body: unknown): Response => Response.json(body, { headers: NO_STORE });

/** A refusal from GitHub access, in the reader's words; anything else propagates. */
export function githubRefusal(error: unknown): Response {
  if (!(error instanceof GitHubAccessRefused)) throw error;
  const status = error.failure === 'github_unavailable' || error.failure === 'rate_limited' ? 503 : 409;
  return Response.json({ error: 'github_access', failure: error.failure, reason: error.message }, { status, headers: NO_STORE });
}

const answered = (present: (answer: unknown) => Response) => (result: GitHubAnswer<unknown>): Response =>
  'refused' in result ? githubRefusal(result.refused) : present(result.answer);

const positiveId = (raw: unknown): number | null => {
  const value = typeof raw === 'string' && /^[1-9][0-9]{0,15}$/.test(raw) ? Number(raw) : raw;
  return Number.isSafeInteger(value) && Number(value) > 0 ? Number(value) : null;
};

const pageIn = (searchParams: URLSearchParams): number | Response => {
  const page = positiveId(searchParams.get('page') ?? '1');
  return page === null || page > MAX_REPOSITORY_PAGE ? badRequest(`page is a whole number from 1 to ${MAX_REPOSITORY_PAGE}.`) : page;
};

export const handleGitHubApp = administerRepositories('appSetup', () => undefined, unstored);

/**
 * `POST /api/github-app/connect` with `{ after? }`: one pass over the Projects an administrator joined, in id order after
 * `after`. `next` is the `after` of the following pass, null when none is left. Settings → Repositories runs it on each
 * visit and on a return from GitHub.
 */
export const handleConnectByRemote = administerRepositories('connect', ({ fields }) => {
  const after = fields.after ?? '';
  return typeof after !== 'string' || after.length > 64 ? badRequest('after is the next value an earlier pass answered.') : after;
}, answered(ok));

const REMOTE_MAX = 512;

/** `GET /api/github-app/remote-projects?after=`: `next` is the `after` of the following answer, null when none is left. */
export const handleRemoteProjects = administerRepositories('remoteProjects', ({ searchParams }) => {
  const after = searchParams.get('after') ?? '';
  return after.length > REMOTE_MAX ? badRequest('after is the next value an earlier answer gave.') : after;
}, unstored);

export const handleGitHubAppInstallations = administerRepositories('installations', ({ searchParams }) => pageIn(searchParams), answered(unstored));

export const handleGitHubAppRepositories = administerRepositories('installationRepositories', ({ params, searchParams }) => {
  const installationId = positiveId(params.installationId);
  if (installationId === null) return badRequest('installationId is GitHub’s numeric installation id.');
  const page = pageIn(searchParams);
  return page instanceof Response ? page : { installationId, page };
}, answered(unstored));

export const handleApproveGitHubAccount = administerRepositories('approveAccount', ({ fields }) =>
  positiveId(fields.installationId) ?? badRequest('Nothing was approved: send { installationId } with GitHub’s numeric installation id.'), answered(ok));

export const handleWithdrawGitHubAccount = administerRepositories('withdrawAccount', ({ params }) =>
  positiveId(params.accountId) ?? badRequest('accountId is GitHub’s numeric account id.'), withdrawn => ok({ withdrawn }));
