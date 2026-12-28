/**
 * Release classification against a modelled GitHub: containment by compare,
 * squash-merged pull requests, the monorepo package map, and the rule that a
 * truncated listing or a failed read is never negative evidence.
 */
import { describe, expect, it } from 'bun:test';
import { githubReads, MAX_LISTED_REFS } from '@myco-server-worker/core/github-refs.js';
import { classifyCommit, resolveRunRefs, type ReleaseRefConfig } from '@myco-server-worker/core/release-classify.js';

import { A, C, D, M, REPO, X, fakeGithub, type Repo } from './helpers/github-fake.js';

const CONFIG: ReleaseRefConfig = {
  productionRefs: ['refs/tags/a/v*', 'refs/tags/b/v*'],
  integrationRefs: ['origin/main'],
  packageMap: [{ pathGlob: 'packages/a/', tagPattern: 'refs/tags/a/v*' }, { pathGlob: 'packages/b/', tagPattern: 'refs/tags/b/v*' }],
};

async function classify(headSha: string | null, changedPaths: string[] = [], opts: { repo?: Repo; maxLookups?: number; fetcher?: typeof fetch; config?: ReleaseRefConfig } = {}) {
  const reads = githubReads({ repositoryId: 1, token: 'fixture-token', maxLookups: opts.maxLookups ?? 50, fetcher: opts.fetcher ?? fakeGithub(opts.repo ?? REPO) });
  const run = await resolveRunRefs(reads, opts.config ?? CONFIG);
  const outcome = await classifyCommit(reads, run, { headSha, changedPaths });
  return { outcome };
}

const state = (o: Awaited<ReturnType<typeof classify>>['outcome']) => (o.kind === 'classified' ? o.classification.state : `unavailable:${o.failure}`);

describe('release classification', () => {

  it('follows a squash-merged pull request to its merge commit', async () => {
    const { outcome } = await classify(C);
    expect(outcome).toMatchObject({ kind: 'classified', classification: { state: 'released', basisKind: 'github_pr_squash', basisSha: M, releasePrNumber: 7 } });
    const pending = await classify(C, ['packages/a/y.ts'], { repo: {
      ...REPO, contains: { ...REPO.contains, 'refs/tags/a/v1.2.0': [A] },
    } });
    expect(pending.outcome).toMatchObject({ kind: 'classified', classification: { state: 'merged_unreleased', basisRef: 'main', basisSha: M, releasePrNumber: 7 } });
  });

  it('checks a monorepo package only against its own tag family', async () => {
    const onlyB = await classify(X, ['packages/b/y.ts']);
    expect(state(onlyB.outcome)).toBe('released');
    const wrongPackage = await classify(X, ['packages/a/y.ts']);
    expect(state(wrongPackage.outcome)).toBe('not_on_release_line');
  });

  it('never reads a truncated listing as absence', async () => {
    const truncated = await classify(D, [], { repo: { ...REPO, link: '<https://api.github.com/x?page=2>; rel="next"' } });
    expect(truncated.outcome).toMatchObject({ kind: 'classified', classification: { state: 'unknown', basisKind: 'ref_check_failed' } });
    const oversized = await classify(D, [], { repo: { ...REPO, tags: Array.from({ length: MAX_LISTED_REFS + 1 }, (_, i) => `refs/tags/a/v0.0.${i}`) } });
    expect(state(oversized.outcome)).toBe('unknown');
  });

});
