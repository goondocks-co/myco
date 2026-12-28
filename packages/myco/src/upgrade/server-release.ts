import { existsSync } from 'node:fs';
import { serverChannel, type ServerChannel, type UpdateReason } from '@goondocks/myco-shared/server-update';
import { RELEASE_POLICY } from '../../scripts/release-policy.mjs';
import { operatorState, type Journal } from '../runtime/operator-state.js';
import { stageBinary, DEFAULT_BINARY_UPDATE_DEPS, type StageBinaryDeps } from './apply-binary.js';
import { fetchMycoReleases, type ReadReleases } from './release-resolver.js';
import { assetName, pickRelease, resolveAssetRefs, resolveTargetTriple, type AssetRefs, type GitHubRelease } from './release-assets.js';

export type ReleaseOptions = {
  mycoHome: string;
  releases?: ReadReleases;
  binary?: StageBinaryDeps;
};

/** The releases of a server's channel, read until its newest one is among them, or the one named. */
export const readServerReleases = (options: Pick<ReleaseOptions, 'releases'>, channel: ServerChannel, exact?: string) =>
  (options.releases ?? (enough => fetchMycoReleases(undefined, enough)))(found => resolve(found, channel, exact) !== null);

export function resolve(releases: GitHubRelease[], channel: ServerChannel, exact?: string) {
  const triple = resolveTargetTriple();
  const release = pickRelease(exact ? releases.filter(r => r.tag_name === 'myco/v' + exact) : releases,
    channel, { asset: assetName(triple), minimumMajor: RELEASE_POLICY.minimumMajor });
  return release && resolveAssetRefs(release, triple);
}

type Unstaged<T = Journal> = T extends Journal ? Omit<T, 'program' | 'digest' | 'v'> : never;

export async function resumeProgram(options: ReleaseOptions, attempt: Unstaged, job: Journal | null) {
  if (job) return await verifiedProgram(options, job) ? job : null;
  const home = options.mycoHome;
  const { stagedProgram, operatorProgram, attemptFile } = operatorState(attempt.target);
  let proof;
  try { proof = stagedProgram(attempt.release).read(home); }
  catch (error) { console.warn('Could not read the staged server program record:', error); }
  if (proof?.attempt !== attempt.attempt) return null;
  const staged: Journal = { ...attempt, v: 1, program: operatorProgram(home, attempt.release), digest: proof.digest };
  if (!await verifiedProgram(options, staged)) return null;
  attemptFile.write(home, staged);
  return staged;
}

export async function stage(options: ReleaseOptions, attempt: Unstaged, releases?: GitHubRelease[],
  { refuse, advance }: { refuse?: (reason: UpdateReason) => Promise<never>; advance?: () => Promise<void> } = {}) {
  const home = options.mycoHome;
  const { attemptFile, stagedProgram } = operatorState(attempt.target);
  const { program, digest } = await stageRelease(home, attempt, options, releases, refuse);
  const job: Journal = { ...attempt, v: 1, program, digest };
  if (advance) {
    // The request can commit before the journal. Keep verification evidence with the staged executable.
    stagedProgram(attempt.release).write(home, { attempt: attempt.attempt, digest });
    await advance();
  }
  attemptFile.write(home, job);
  return job;
}

async function stageRelease(home: string, attempt: Pick<Journal, 'target' | 'channel' | 'release'>,
  options: Pick<ReleaseOptions, 'releases' | 'binary'>, releases?: GitHubRelease[], refuse?: (reason: UpdateReason) => Promise<never>) {
  const { operatorHome, operatorProgram } = operatorState(attempt.target);
  // A list read for the channel's newest release need not reach back to the one this attempt holds.
  const refs = resolve(releases ?? [], attempt.channel, attempt.release)
    ?? resolve(await readServerReleases(options, attempt.channel, attempt.release), attempt.channel, attempt.release);
  if (!refs || refs.targetVersion !== attempt.release) {
    if (refuse) return refuse('unavailable');
    throw new Error('Recovery needs the requested release on this machine.');
  }
  const binary = options.binary ?? DEFAULT_BINARY_UPDATE_DEPS;
  await downloadProgram(operatorHome(home), refs, binary, refuse);
  const program = operatorProgram(home, attempt.release);
  return { program, digest: await binary.computeSha256(program) };
}

export async function downloadProgram(root: string, refs: AssetRefs, binary: StageBinaryDeps = DEFAULT_BINARY_UPDATE_DEPS,
  refuse?: (reason: UpdateReason) => Promise<never>) {
  const staged = await stageBinary({ refs, platform: process.platform, home: root, localAppData: root,
    signal: AbortSignal.timeout(10 * 60_000) }, binary);
  if ('error' in staged) {
    if (refuse && staged.verificationFailed) return refuse('verification_failed');
    throw new Error(staged.error);
  }
}

export function restoreServerRelease(home: string, release: string, options: Pick<ReleaseOptions, 'releases' | 'binary'> = {}) {
  return stageRelease(home, { release, channel: serverChannel(release, null), target: 'local' }, options);
}

export async function verifiedProgram(options: ReleaseOptions, job: Journal) {
  const program = operatorState(job.target).operatorProgram(options.mycoHome, job.release);
  return job.program === program && existsSync(program) &&
    job.digest === await (options.binary ?? DEFAULT_BINARY_UPDATE_DEPS).computeSha256(program);
}
