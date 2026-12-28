import { describe, it, expect } from 'bun:test';
import { resolveMycoVersions, resolveTargetTriple, resolveAssetRefs, assetName, pickRelease, parseSha256Sum, type GitHubRelease } from '@myco/upgrade/release-assets';

describe('resolveTargetTriple and assetName', () => {

  it('resolves a Windows ARM64 machine\'s update to the ARM64 asset', () => {
    const asset = (name: string) => ({ name, browser_download_url: `https://example.invalid/${name}` });
    const release = { tag_name: 'myco/v2.0.0', prerelease: false, assets: ['myco-windows-x64.exe', 'myco-windows-arm64.exe', 'SHA256SUMS'].map(asset) };
    expect(resolveAssetRefs(release, resolveTargetTriple('win32', 'arm64'))).toMatchObject({ assetUrl: 'https://example.invalid/myco-windows-arm64.exe', assetName: 'myco-windows-arm64.exe' });
  });
});

// ---------------------------------------------------------------------------
// Fixture releases for pickRelease tests
// ---------------------------------------------------------------------------
function makeRelease(
  tagName: string,
  prerelease: boolean,
): GitHubRelease {
  return {
    tag_name: tagName,
    prerelease,
    assets: [
      {
        name: `myco-darwin-arm64`,
        browser_download_url: `https://github.com/goondocks-co/myco/releases/download/${encodeURIComponent(tagName)}/myco-darwin-arm64`,
      },
    ],
  };
}

// ---------------------------------------------------------------------------
// pickRelease
// ---------------------------------------------------------------------------
describe('pickRelease', () => {

  it('prerelease detection: prerelease flag OR semver prerelease component', () => {
    // Tag is labeled prerelease:false but has -alpha in version (semver component)
    const fixture: GitHubRelease[] = [
      makeRelease('myco/v2.0.0-alpha.1', false), // flag says false, semver says prerelease
      makeRelease('myco/v1.9.0', false),
    ];
    // stable channel should NOT pick the alpha even though flag is false
    const stableResult = pickRelease(fixture, 'stable');
    expect(stableResult?.tag_name).toBe('myco/v1.9.0');
    // Beta admits beta and stable tags.
    const betaResult = pickRelease(fixture, 'beta');
    expect(betaResult?.tag_name).toBe('myco/v1.9.0');
    expect(pickRelease(fixture, 'alpha')?.tag_name).toBe('myco/v2.0.0-alpha.1');
  });
});

// ---------------------------------------------------------------------------
// parseSha256Sum
// ---------------------------------------------------------------------------
describe('parseSha256Sum', () => {
  it('returns the digest listed for exactly the named asset, in text or binary mode, and null for one not listed', () => {
    const digest = (hex: string) => hex.repeat(64);
    const text = [`${digest('a')}  myco-darwin-arm64`, `${digest('b')} *myco-darwin-x64`, `${digest('c')}  other-file`].join('\n');
    expect(['myco-darwin-arm64', 'myco-darwin-x64', 'other-file', 'myco-windows-x64.exe'].map((asset) => parseSha256Sum(text, asset)))
      .toEqual([digest('a'), digest('b'), digest('c'), null]);
    expect(parseSha256Sum('', 'myco-darwin-arm64')).toBeNull();
  });
});

describe('resolveMycoVersions', () => {
  function makeReleaseFull(
    tagName: string,
    prerelease: boolean,
  ): GitHubRelease {
    return { tag_name: tagName, prerelease, assets: [] };
  }
  it('stable+beta fixture: latest_stable is highest non-prerelease, latest_beta is highest prerelease', () => {
    const releases: GitHubRelease[] = [
      makeReleaseFull('myco/v1.4.0', false),        // stable
      makeReleaseFull('myco/v1.3.0-beta.1', true),  // prerelease
      makeReleaseFull('myco/v1.5.0-beta.2', true),  // prerelease (higher)
      makeReleaseFull('myco-team/v9.9.9', false),   // sibling — must be excluded
    ];

    const result = resolveMycoVersions(releases);
    expect(result.latest_stable).toBe('1.4.0');
    expect(result.latest_beta).toBe('1.5.0-beta.2');
  });
});
