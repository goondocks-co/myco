/** Which release this machine may install: the one answer behind an update, its check and a runner's own updates. */
import { isV2Version, releaseKey, RELEASE_POLICY } from '../../scripts/release-policy.mjs';
import { holdingServer, type ServedBound } from '@myco/runner/served-release.js';
import type { ReleaseChannel } from '../constants/update.js';
import { assetName, pickRelease, type AssetRefs, type GitHubRelease, type TargetTriple } from './release-assets.js';

/** A release only a server keeps this machine from. */
export interface HeldRelease { version: string; by: ServedBound }
/** What a choice comes to once its files are known; `held` only where nothing newer may be installed. */
export interface ReleaseRefs { refs: AssetRefs | null; held?: HeldRelease }

/** Whether `channel` offers releases of the kind `version` is. */
export function channelAdmits(version: string, channel: ReleaseChannel): boolean {
  const phase = releaseKey(version)?.phase;
  return phase !== undefined && (RELEASE_POLICY.channels[channel] as readonly string[]).includes(phase);
}

/** The release a person named, where a server holds it back. The installed one is held by nothing. */
export function heldRelease(version: string, currentVersion: string, bounds: readonly ServedBound[]): HeldRelease | undefined {
  const by = version === currentVersion ? undefined : holdingServer(version, bounds);
  return by === undefined ? undefined : { version, by };
}

/**
 * The newest of `offered` that the channel, this platform and the servers in `bounds` admit, the installed one included.
 * Where that leaves nothing newer to install and a server is why, `held` names the release it keeps back.
 */
export function chooseRelease(offered: GitHubRelease[], { channel, currentVersion, triple, bounds }: {
  channel: ReleaseChannel; currentVersion: string; triple: TargetTriple; bounds: readonly ServedBound[];
}): { release: GitHubRelease | null; held?: HeldRelease } {
  const versionOf = (release: GitHubRelease): string => release.tag_name.slice('myco/v'.length);
  const firstLine = !isV2Version(currentVersion) && releaseKey(currentVersion) !== null;
  const pick = (releases: GitHubRelease[]): GitHubRelease | null => pickRelease(releases, channel,
    firstLine ? { maximumMajor: 1 } : { asset: assetName(triple), currentVersion, minimumMajor: 2 });
  const release = pick(offered.filter(each => holdingServer(versionOf(each), bounds) === undefined));
  if (release !== null && versionOf(release) !== currentVersion) return { release };
  const newest = pick(offered);
  const held = newest === null ? undefined : heldRelease(versionOf(newest), currentVersion, bounds);
  return { release, ...(held === undefined ? {} : { held }) };
}
