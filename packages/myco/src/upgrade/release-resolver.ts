/**
 * Daemon-side myco release resolver (the impure fetch layer over the pure
 * `release-assets` module).
 *
 * Given a release channel, fetch the GitHub releases list, pick the channel's
 * release, and resolve the binary-update references for THIS machine's target
 * triple — the `{ assetUrl, sha256sumsUrl, assetName, targetVersion }` the
 * `stageBinary` primitive consumes.
 *
 * The daemon resolves these BEFORE it spawns the detached `__apply-update`
 * orchestrator, because the orchestrator runs after the daemon has exited and
 * must not re-discover the release itself. Keeping the resolution in the daemon
 * also means a resolution failure (offline, rate-limited, no asset for this
 * platform) surfaces as a clean update-time error instead of stranding a
 * half-spawned orchestrator.
 *
 * `release-assets` stays pure; the single `fetch` lives here.
 */

import semver from 'semver';
import { isV2Version } from '../../scripts/release-policy.mjs';

import {
  mycoReleasesApiUrl,
  githubHeaders,
  pickRelease,
  resolveAssetRefs,
  resolveTargetTriple,
  assetName,
  type GitHubRelease,
} from './release-assets.js';
import { chooseRelease, type ReleaseRefs } from './release-choice.js';
import type { ServedBound } from '../runner/served-release.js';
import { getPluginVersion } from '../version.js';
export type ReleaseFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
import type { ReleaseChannel } from '../constants/update.js';

/** Timeout for the GitHub releases fetch. Mirrors the update-checker probe. */
const RELEASES_FETCH_TIMEOUT_MS = 10_000;

/** Injectable dependencies (real implementations by default; tests override). */
export interface MycoReleaseResolverDeps {
  /** Fetch the GitHub releases list (already token-aware via githubHeaders). */
  fetchReleases: ReadReleases;
  /** Resolve this machine's target triple (process.platform/arch by default). */
  targetTriple: () => ReturnType<typeof resolveTargetTriple>;
}

/** Bound release discovery; exhaustion fails instead of choosing from a partial list. */
export const MAX_RELEASE_PAGES = 100;

export class ReleaseSourceUnavailable extends Error {}
const unreachable = (cause: unknown) => new ReleaseSourceUnavailable(`Could not read the list of Myco releases: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });

/** Whether the releases read so far settle what is asked. */
export type Enough = (found: GitHubRelease[]) => boolean;
/** Reads the list of releases, all of it unless `enough` says earlier that it need not. */
export type ReadReleases = (enough?: Enough) => Promise<GitHubRelease[]>;

/**
 * GitHub lists the newest first and allows an address 60 anonymous reads an hour, so a look stops at the page that settles it.
 * Versions only rise from one release to the next, so a higher one would have to stand over a hundred releases back to be missed.
 */
export async function fetchMycoReleases(fetchFn: ReleaseFetch = globalThis.fetch, enough: Enough = () => false): Promise<GitHubRelease[]> {
  const releases: GitHubRelease[] = [];
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const url = mycoReleasesApiUrl() + (page === 1 ? '' : `&page=${page}`);
    const init = { headers: githubHeaders(), signal: AbortSignal.timeout(RELEASES_FETCH_TIMEOUT_MS) };
    let res;
    try { res = await fetchFn(url, init); }
    catch (cause) { throw unreachable(cause); }
    if (res.status === 403 || res.status === 429 || res.status >= 500) throw new ReleaseSourceUnavailable(`GitHub releases responded with ${res.status}`);
    if (!res.ok) throw new Error(`GitHub releases responded with ${res.status}`);
    let body;
    try { body = await res.text(); }
    catch (cause) { throw unreachable(cause); }
    const batch = JSON.parse(body) as GitHubRelease[];
    if (!Array.isArray(batch)) throw new Error('GitHub releases response must be an array');
    releases.push(...batch);
    if (batch.length < 100 || enough(releases)) return releases;
  }
  throw new Error(`GitHub release discovery exceeded ${MAX_RELEASE_PAGES} pages`);
}

export const DEFAULT_RELEASE_RESOLVER_DEPS: MycoReleaseResolverDeps = {
  fetchReleases: enough => fetchMycoReleases(undefined, enough),
  targetTriple: () => resolveTargetTriple(),
};

/**
 * Resolve the binary-update refs for the given channel + this machine.
 *
 * Answers no refs when no release matches the channel (e.g. a stable channel
 * against a beta-only repo) or the resolved release has no asset for this
 * platform, and names the release a server in `bounds` holds back. Throws only on a hard fetch/triple failure the caller should
 * surface (offline, rate-limited, unsupported platform).
 */
export async function resolveMycoBinaryUpdateRefs(
  channel: ReleaseChannel,
  deps: MycoReleaseResolverDeps = DEFAULT_RELEASE_RESOLVER_DEPS,
  currentVersion: string = getPluginVersion(),
  bounds: readonly ServedBound[] = [],
): Promise<ReleaseRefs> {
  const triple = deps.targetTriple();
  const releases = await deps.fetchReleases(found => chooseRelease(found, { channel, currentVersion, triple, bounds }).release !== null);
  const isV2 = isV2Version(currentVersion);
  const { release, ...held } = chooseRelease(releases, { channel, currentVersion, triple, bounds });
  if (!release) {
    const candidate = pickRelease(releases, channel, { asset: assetName(triple), minimumMajor: isV2 ? 2 : 1, maximumMajor: isV2 ? undefined : 1 });
    if (candidate && isV2 && semver.lt(candidate.tag_name.slice(6), currentVersion)) console.warn(`Newest eligible ${channel} release ${candidate.tag_name.slice(6)} is older than installed ${currentVersion}; staying put.`);
    return { refs: null, ...held };
  }
  return { refs: resolveAssetRefs(release, triple), ...held };
}

