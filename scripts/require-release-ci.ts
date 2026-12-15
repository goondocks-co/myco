import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface CiRun {
  id: number;
  head_sha: string;
  head_branch: string;
  event: string;
  status: string;
  conclusion: string | null;
}
export interface CiJob {
  name: string;
  head_sha?: string;
  conclusion: string | null;
}

const WORKFLOW = 'ci.yml';
const AGGREGATE_JOB = 'check';
const POLL_MS = 20_000;
const MAX_WAIT_MS = 40 * 60_000;

export function latestExactCiRun(runs: CiRun[], sha: string): CiRun | null {
  return runs
    .filter((run) => run.head_sha === sha && run.head_branch === 'main' && run.event === 'push')
    .sort((a, b) => b.id - a.id)[0] ?? null;
}

export function releaseCiDecision(run: CiRun | null, jobs: CiJob[], sha: string): { state: 'waiting' | 'refused' | 'passed'; reason: string } {
  if (run === null) return { state: 'waiting', reason: `no main push CI run for ${sha}` };
  if (run.head_sha !== sha || run.head_branch !== 'main' || run.event !== 'push') {
    return { state: 'refused', reason: 'CI run belongs to another commit or event' };
  }
  if (run.status !== 'completed') return { state: 'waiting', reason: `CI run ${run.id} is ${run.status}` };
  if (run.conclusion !== 'success') return { state: 'refused', reason: `CI run ${run.id} concluded ${run.conclusion}` };
  const checks = jobs.filter((job) => job.name === AGGREGATE_JOB && job.head_sha === sha);
  if (checks.length !== 1 || checks[0].conclusion !== 'success') {
    return { state: 'refused', reason: `CI run ${run.id} has no successful ${AGGREGATE_JOB} aggregate for ${sha}` };
  }
  return { state: 'passed', reason: `CI run ${run.id} and its ${AGGREGATE_JOB} aggregate succeeded for ${sha}` };
}

export type GithubRequest = (url: string, init?: RequestInit) => Promise<Response>;

function isJob(value: unknown): value is CiJob {
  return !!value && typeof value === 'object' && 'name' in value && typeof value.name === 'string'
    && 'conclusion' in value && (typeof value.conclusion === 'string' || value.conclusion === null)
    && (!('head_sha' in value) || typeof value.head_sha === 'string');
}

function isRun(value: unknown): value is CiRun {
  return !!value && typeof value === 'object' && 'conclusion' in value && (typeof value.conclusion === 'string' || value.conclusion === null)
    && 'id' in value && typeof value.id === 'number' && 'head_sha' in value && typeof value.head_sha === 'string'
    && 'head_branch' in value && typeof value.head_branch === 'string' && 'event' in value && typeof value.event === 'string'
    && 'status' in value && typeof value.status === 'string';
}

async function githubJson(path: string, token: string, request: GithubRequest = fetch) {
  const response = await request(`https://api.github.com${path}`, {
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
    },
  });
  if (!response.ok) throw new Error(`GitHub Actions API ${path} returned HTTP ${response.status}`);
  return { body: await response.json(), link: response.headers.get('link') };
}

function nextJobsPage(link: string | null, path: string, currentPage: number) {
  const next = link?.split(',').filter((part) => /;\s*rel="next"(?:\s*;|\s*$)/.test(part)) ?? [];
  if (next.length === 0) return null;
  if (next.length !== 1) throw new Error('GitHub Actions jobs response has multiple next pages');
  const match = /^\s*<([^>]+)>/.exec(next[0]);
  if (match === null) throw new Error('GitHub Actions jobs response has a malformed next page');
  const url = new URL(match[1]);
  const page = Number(url.searchParams.get('page'));
  if (url.origin !== 'https://api.github.com' || url.pathname !== path
      || url.searchParams.get('filter') !== 'latest' || url.searchParams.get('per_page') !== '100'
      || [...url.searchParams.keys()].sort().join(',') !== 'filter,page,per_page'
      || !Number.isSafeInteger(page) || page !== currentPage + 1) {
    throw new Error('GitHub Actions jobs next page is outside the required latest-job listing');
  }
  return page;
}

export async function readGithubJobs(base: string, runId: number | string, token: string, request?: GithubRequest): Promise<CiJob[]> {
  const path = `${base}/runs/${runId}/jobs`;
  const jobs: CiJob[] = [];
  let page = 1;
  for (;;) {
    const { body, link } = await githubJson(`${path}?filter=latest&per_page=100&page=${page}`, token, request);
    if (!body || typeof body !== 'object' || !('jobs' in body) || !Array.isArray(body.jobs) || !body.jobs.every(isJob)
      || !('total_count' in body) || typeof body.total_count !== 'number' || !Number.isSafeInteger(body.total_count) || body.total_count < 0) {
      throw new Error('GitHub Actions jobs response has no valid jobs or total_count');
    }
    jobs.push(...body.jobs);
    if (jobs.length > body.total_count) throw new Error('GitHub Actions jobs response exceeds total_count');
    const next = nextJobsPage(link, path, page);
    if (next === null) {
      if (jobs.length !== body.total_count) throw new Error('GitHub Actions jobs response omitted a page');
      return jobs;
    }
    if (jobs.length === body.total_count) throw new Error('GitHub Actions jobs response links beyond total_count');
    page = next;
  }
}

async function main() {
  const repo = process.env.GITHUB_REPOSITORY;
  const token = process.env.GITHUB_TOKEN;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo ?? '') || !token) {
    throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN are required');
  }
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error('tag checkout did not resolve to a commit SHA');
  const base = `/repos/${repo}/actions`;
  const deadline = Date.now() + MAX_WAIT_MS;
  for (;;) {
    const query = new URLSearchParams({ branch: 'main', event: 'push', head_sha: sha, per_page: '100' });
    const { body: runs } = await githubJson(`${base}/workflows/${WORKFLOW}/runs?${query}`, token);
    if (!runs || typeof runs !== 'object' || !('workflow_runs' in runs) || !Array.isArray(runs.workflow_runs) || !runs.workflow_runs.every(isRun)) {
      throw new Error('Invalid GitHub Actions workflow runs');
    }
    const run = latestExactCiRun(runs.workflow_runs, sha);
    const jobs = run?.status === 'completed' && run.conclusion === 'success'
      ? await readGithubJobs(base, run.id, token)
      : [];
    const decision = releaseCiDecision(run, jobs, sha);
    process.stdout.write(`${decision.reason}\n`);
    if (decision.state === 'passed') return;
    if (decision.state === 'refused' || Date.now() >= deadline) {
      throw new Error(`release refused: ${decision.reason}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
