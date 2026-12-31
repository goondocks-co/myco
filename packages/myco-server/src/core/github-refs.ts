/**
 * The GitHub reads release reconciliation relies on, and nothing else.
 *
 * A Deployment holds no checkout, so containment is asked of GitHub rather
 * than of `git merge-base`. Repository and ref reads establish the inputs;
 * commit, comparison and pull request reads establish the evidence.
 *
 * **Every read counts against one budget, spent or refused.** The budget is
 * the per-run lookup ceiling the Project configured; a read that would exceed
 * it is refused as `budget_exhausted` without leaving the process, so a run
 * never makes more requests than the owner allowed. Completed reads are
 * shared by all sessions in the check and refreshed on the next check.
 *
 * **A failure is named, never collapsed into "no".** A rejected token, a rate
 * limit, a timeout and a truncated listing each come back as their own
 * failure, and the classifier
 * treats every one of them as the absence of evidence rather than as evidence
 * of absence.
 *
 * **Compare direction.** `compare/{sha}...{ref}` answers `ahead` or
 * `identical` exactly when `ref` contains `sha`; `behind` and `diverged` mean
 * it does not. A squash-merged pull request's head reads `diverged` against
 * its base; its merge commit, from the pull-request read, is what the base
 * contains.
 *
 * **The repository is named by GitHub's numeric id**, so a rename or transfer
 * reads the same repository. A redirect is answered, never followed.
 *
 * The token is sent only as the Authorization header of these requests and is
 * never returned, logged or placed in evidence.
 */

import { withDeadline } from './deadline.js';
import { GITHUB_API_ORIGIN } from '@goondocks/myco-shared/github-api';
import type { OutboundFetch } from './adapters.js';

export const GITHUB_READ_TIMEOUT_MS = 5_000;

/** A tag listing longer than this is treated as truncated rather than read whole. */
export const MAX_LISTED_REFS = 2_000;

export type GithubFailure =
  | 'budget_exhausted'
  | 'credential_rejected'
  | 'rate_limited'
  | 'not_found'
  | 'truncated'
  | 'timeout'
  | 'network'
  | 'unexpected_response';

export type GithubRead<T> = { ok: true; value: T } | { ok: false; failure: GithubFailure; status?: number };

export type CompareStatus = 'ahead' | 'identical' | 'behind' | 'diverged';

interface ListedRef {
  ref: string;
  sha: string;
}

export interface MergedPull {
  number: number;
  mergeCommitSha: string;
  baseRef: string;
}

export interface GithubReads {
  /** Whether the repository is reachable with this token. */
  repository(): Promise<GithubRead<{ defaultBranch: string }>>;
  /** Every ref under `refs/{prefix}` with the object it points at, or `truncated` when GitHub signals more or the list exceeds the bound. */
  matchingRefs(prefix: string): Promise<GithubRead<ListedRef[]>>;
  /** The commit a branch points at. */
  branchHead(branch: string): Promise<GithubRead<string>>;
  /** Whether `ref` contains `sha`. */
  compare(sha: string, ref: string): Promise<GithubRead<CompareStatus>>;
  /** Whether the commit exists on GitHub. */
  commit(sha: string): Promise<GithubRead<true>>;
  /** The merged pull requests GitHub associates with the commit. */
  mergedPullsForCommit(sha: string): Promise<GithubRead<{ pulls: MergedPull[]; complete: boolean }>>;
  /** The commits on a merged pull request, one page at a time. */
  pullCommits(number: number, page: number): Promise<GithubRead<{ shas: string[]; more: boolean }>>;
  lookupsUsed(): number;
}

interface GithubReadOptions {
  repositoryId: number;
  token: string;
  maxLookups: number;
  fetcher?: OutboundFetch;
  timeoutMs?: number;
}

const SHA_GRAMMAR = /^[0-9a-f]{40}$/;

export const isCommitSha = (value: unknown): value is string => typeof value === 'string' && SHA_GRAMMAR.test(value);

const COMPARE_STATUSES = new Set<string>(['ahead', 'identical', 'behind', 'diverged']);

/** GitHub's rate-limit wording, primary and secondary; a secondary limit's 403 can carry no limit header. */
const RATE_LIMIT_MESSAGE = /rate limit/i;

/**
 * A refused read, named. A 429, or a 403 carrying `x-ratelimit-remaining: 0`, `retry-after` or GitHub's rate-limit
 * message, is a rate limit. Any other 401 or 403 refused the token.
 */
async function failureFor(response: Response): Promise<GithubFailure> {
  const { status, headers } = response;
  if (status === 429 || (status === 403 && (headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after') || RATE_LIMIT_MESSAGE.test(await response.text())))) return 'rate_limited';
  if (status === 401 || status === 403) return 'credential_rejected';
  if (status === 404 || status === 422) return 'not_found';
  return 'unexpected_response';
}

const encodeRef = (ref: string) => ref.split('/').map(encodeURIComponent).join('/');

export function githubReads(options: GithubReadOptions): GithubReads {
  if (!Number.isSafeInteger(options.repositoryId) || options.repositoryId <= 0) throw new Error('A GitHub repository is named by its numeric id.');
  const fetcher = options.fetcher ?? fetch;
  const timeoutMs = options.timeoutMs ?? GITHUB_READ_TIMEOUT_MS;
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'myco-release-provenance',
    authorization: `Bearer ${options.token}`,
  };
  let used = 0;

  async function request<T>(path: string, parse: (body: unknown, response: Response) => GithubRead<T>): Promise<GithubRead<T>> {
    if (used >= options.maxLookups) return { ok: false, failure: 'budget_exhausted' };
    used += 1;
    return withDeadline(timeoutMs, async (signal) => {
      try {
        const response = await fetcher(`${GITHUB_API_ORIGIN}/repositories/${options.repositoryId}${path ? `/${path}` : ''}`, { headers, signal, redirect: 'manual' });
        if (!response.ok) return { ok: false, failure: await failureFor(response), status: response.status };
        return parse(await response.json(), response);
      } catch (error) {
        return { ok: false, failure: signal.aborted ? 'timeout' : error instanceof SyntaxError ? 'unexpected_response' : 'network' };
      }
    });
  }

  const cache = new Map<string, GithubRead<unknown>>();
  async function read<T>(path: string, parse: (body: unknown, response: Response) => GithubRead<T>): Promise<GithubRead<T>> {
    // Each path has one response parser and result type.
    const held = cache.get(path) as GithubRead<T> | undefined;
    if (held !== undefined) return held;
    const result = await request(path, parse);
    if (result.ok || result.failure === 'not_found' || result.failure === 'truncated') cache.set(path, result);
    return result;
  }

  const bad = { ok: false, failure: 'unexpected_response' } as const;
  const hasNextPage = (response: Response) => /rel="next"/.test(response.headers.get('link') ?? '');

  return {
    repository: () => read('', (body) => {
      const branch = (body as { default_branch?: unknown } | null)?.default_branch;
      return typeof branch === 'string' ? { ok: true, value: { defaultBranch: branch } } : bad;
    }),
    matchingRefs: (prefix) => read(`git/matching-refs/${encodeRef(prefix)}`, (body, response) => {
      if (!Array.isArray(body)) return bad;
      if (hasNextPage(response) || body.length > MAX_LISTED_REFS) return { ok: false, failure: 'truncated' };
      const refs: ListedRef[] = [];
      for (const entry of body as Array<{ ref?: unknown; object?: { sha?: unknown } }>) {
        if (typeof entry.ref === 'string' && typeof entry.object?.sha === 'string') refs.push({ ref: entry.ref, sha: entry.object.sha });
      }
      return { ok: true, value: refs };
    }),
    branchHead: (branch) => read(`git/ref/heads/${encodeRef(branch)}`, (body) => {
      const head = (body as { object?: { sha?: unknown } } | null)?.object?.sha;
      return isCommitSha(head) ? { ok: true, value: head } : bad;
    }),
    compare: (sha, ref) => read(`compare/${sha}...${encodeRef(ref)}?per_page=1`, (body) => {
      const status = (body as { status?: unknown } | null)?.status;
      return typeof status === 'string' && COMPARE_STATUSES.has(status) ? { ok: true, value: status as CompareStatus } : bad;
    }),
    commit: (sha) => read(`commits/${sha}?per_page=1`, (body) => (
      (body as { sha?: unknown } | null)?.sha === sha ? { ok: true, value: true } : bad
    )),
    mergedPullsForCommit: (sha) => read(`commits/${sha}/pulls?per_page=100`, (body, response) => {
      if (!Array.isArray(body)) return bad;
      const pulls: MergedPull[] = [];
      let complete = !hasNextPage(response);
      for (const entry of body as Array<{ number?: unknown; merged_at?: unknown; merge_commit_sha?: unknown; base?: { ref?: unknown } } | null>) {
        if (entry?.merged_at === null) continue;
        if (typeof entry?.merged_at !== 'string' || !entry.merged_at
          || typeof entry.number !== 'number' || !Number.isSafeInteger(entry.number) || entry.number < 1
          || !isCommitSha(entry.merge_commit_sha) || typeof entry.base?.ref !== 'string') {
          complete = false;
          continue;
        }
        pulls.push({ number: entry.number, mergeCommitSha: entry.merge_commit_sha, baseRef: entry.base.ref });
      }
      return { ok: true, value: { pulls, complete } };
    }),
    pullCommits: (number, page) => read(`pulls/${number}/commits?per_page=100&page=${page}`, (body, response) => {
      if (!Array.isArray(body)) return bad;
      const shas = (body as Array<{ sha?: unknown } | null>).map(entry => entry?.sha).filter(isCommitSha);
      return { ok: true, value: { shas, more: hasNextPage(response) } };
    }),
    lookupsUsed: () => used,
  };
}
