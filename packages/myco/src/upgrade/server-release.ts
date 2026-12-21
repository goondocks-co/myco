import { existsSync } from 'node:fs';
import type { ServerChannel, UpdateReason } from '@goondocks/myco-shared/server-update';
import { RELEASE_POLICY } from '../../scripts/release-policy.mjs';
import { attemptFile, operatorHome, operatorProgram, type Journal } from '../runtime/operator-state.js';
import { stageBinary, DEFAULT_BINARY_UPDATE_DEPS, type StageBinaryDeps } from './apply-binary.js';
import { fetchMycoReleases } from './release-resolver.js';
import { assetName, pickRelease, resolveAssetRefs, resolveTargetTriple, type GitHubRelease } from './release-assets.js';

export type ReleaseOptions = {
  mycoHome: string;
  releases?: () => Promise<GitHubRelease[]>;
  binary?: StageBinaryDeps;
};

export function resolve(releases: GitHubRelease[], channel: ServerChannel, exact?: string) {
  const triple = resolveTargetTriple();
  const release = pickRelease(exact ? releases.filter(r => r.tag_name === 'myco/v' + exact) : releases,
    channel, { asset: assetName(triple), minimumMajor: RELEASE_POLICY.minimumMajor });
  return release && resolveAssetRefs(release, triple);
}

export async function stage(options: ReleaseOptions, attempt: Omit<Journal, 'program' | 'digest' | 'v'>,
  releases?: GitHubRelease[], refuse?: (reason: UpdateReason) => Promise<never>) {
  const home = options.mycoHome;
  const refs = resolve(releases ?? await (options.releases ?? fetchMycoReleases)(), attempt.channel, attempt.release);
  if (!refs || refs.targetVersion !== attempt.release) {
    if (refuse) return refuse('unavailable');
    throw new Error('Recovery needs the requested release on this machine.');
  }
  const binary = options.binary ?? DEFAULT_BINARY_UPDATE_DEPS;
  const root = operatorHome(home);
  const staged = await stageBinary({ refs, platform: process.platform, home: root, localAppData: root,
    signal: AbortSignal.timeout(10 * 60_000) }, binary);
  if ('error' in staged) {
    if (refuse && staged.verificationFailed) return refuse('verification_failed');
    throw new Error(staged.error);
  }
  const program = operatorProgram(home, attempt.release);
  const job: Journal = { ...attempt, v: 1, program, digest: await binary.computeSha256(program) };
  attemptFile.write(home, job);
  return job;
}

export async function verifiedProgram(options: ReleaseOptions, job: Journal) {
  const program = operatorProgram(options.mycoHome, job.release);
  return job.program === program && existsSync(program) &&
    job.digest === await (options.binary ?? DEFAULT_BINARY_UPDATE_DEPS).computeSha256(program);
}
