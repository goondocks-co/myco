import type { ReleaseChannel } from '../src/constants/update.js';
import type { GitHubRelease } from '../src/upgrade/release-assets.js';
export { RELEASE_POLICY, isDevelopmentVersion, releaseKey, compareReleaseVersions } from '../../myco-shared/src/release-policy.mjs';
export function selectChannelRelease<T extends GitHubRelease>(releases: T[], channel: ReleaseChannel, options?: {
  asset?: string;
  currentVersion?: string;
  minimumMajor?: number;
  maximumMajor?: number;
}): T | null;
export function renderReleaseSelector(): string;
export function renderPowerShellReleaseSelector(): string;

export function isV2Version(version: string): boolean;

export function isStampedSourceVersion(version: string): boolean;

export { SOURCE_VERSION_PATTERN } from './install-marker-schema.mjs';
