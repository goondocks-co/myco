import { renderOperatorSql, reportServerUpdateSql } from '@goondocks/myco-shared/server-update';
import { describe, expect, it } from 'bun:test';
import { selectChannelRelease } from '../../packages/myco/scripts/release-policy.mjs';
import { fetchMycoReleases, ReleaseSourceUnavailable, resolveMycoBinaryUpdateRefs } from '../../packages/myco/src/upgrade/release-resolver.js';
import { resolveMycoPackageCheck } from '../../packages/myco/src/upgrade/checker.js';
import { resolveTargetTriple, type GitHubRelease } from '../../packages/myco/src/upgrade/release-assets.js';

const triple = resolveTargetTriple();
const asset = `myco-${triple}`;
const release = (version: string, extra: Partial<GitHubRelease> = {}): GitHubRelease => ({
  tag_name: `myco/v${version}`, prerelease: version.includes('-'), draft: false,
  assets: [asset, 'SHA256SUMS'].map(name => ({ name, browser_download_url: `https://example.test/${version}/${name}` })), ...extra,
});
const mixed = [
  release('2.0.0'), release('2.1.0-alpha.10'), release('2.1.0-alpha.2'), release('2.0.1-beta.10'), release('2.0.1-beta.2'),
  release('9.0.0-rc.1'), release('9.0.0', { draft: true }), release('9.0.0', { prerelease: true }),
  release('9.0.0-alpha.01'), release('9.0.0-alpha'), release('09.0.0'), release('9.0.0garbage'),
  release('9.0.0-beta.1+build'), release('9.0.0-beta.1', { assets: [] }),
  release('9.0.0', { tag_name: 'myco-shared/v9.0.0' }), release('1.4.8'),
];

describe('one channel policy for install and update', () => {

  it('rejects operator values that cannot be sent as a single literal command', () => {
    const report = reportServerUpdateSql({ id: 'pending', attempt: 'owner', generation: 'binding', release: '2.0.1' }, { result: 'failed', reason: 'update_failed' }, 1);
    for (const values of [[], ['bad\0id', ...report.values.slice(1)], [1.5, ...report.values.slice(1)]])
      expect(() => renderOperatorSql({ ...report, values })).toThrow('Invalid operator SQL value');
  });
  it('reads later pages and refuses API failures rather than selecting a partial list', async () => {
    const first = Array.from({ length: 100 }, (_, i) => release(`2.1.0-alpha.${100 - i}`));
    const urls: string[] = [];
    const releases = await fetchMycoReleases(async url => { urls.push(String(url)); return Response.json(urls.length === 1 ? first : [release('2.0.0')]); });
    expect(releases).toHaveLength(101);
    expect(selectChannelRelease(releases, 'stable')?.tag_name).toBe('myco/v2.0.0');
    const asked: string[] = [];
    const page = async (url: unknown) => { asked.push(String(url)); return Response.json(asked.length % 2 ? first : [release('2.0.0')]); };
    const look = (channel: 'alpha' | 'stable') => resolveMycoBinaryUpdateRefs(channel, { fetchReleases: enough => fetchMycoReleases(page, enough), targetTriple: () => triple }, '2.0.0-alpha.1');
    expect([(await look('alpha')).refs?.targetVersion, asked.length], 'the first page settles it').toEqual(['2.1.0-alpha.100', 1]);
    asked.length = 0;
    expect([(await look('stable')).refs?.targetVersion, asked.length], 'the first page has none of this channel').toEqual(['2.0.0', 2]);
    const lost = new ReadableStream({ start(controller) { controller.error(new TypeError('reset')); } });
    await expect(fetchMycoReleases(async () => new Response(lost))).rejects.toBeInstanceOf(ReleaseSourceUnavailable);
    await expect(fetchMycoReleases(async () => new Response('{'))).rejects.toBeInstanceOf(SyntaxError);
    let call = 0;
    await expect(fetchMycoReleases(async () => ++call === 1 ? Response.json(first) : new Response('', { status: 503 }))).rejects.toThrow('503');
  });
  it('stable selects no prerelease; beta selects no alpha or rc', () => {
    const releases = [release('2.0.0-alpha.1'), release('2.0.0-beta.1'), release('2.0.0-rc.1')];
    expect(selectChannelRelease(releases, 'stable')).toBeNull();
    expect(selectChannelRelease(releases.slice(0, 1), 'beta')).toBeNull();
  });
  it('removing the newest alpha tag never downgrades an installed alpha machine', async () => {
    const current = '2.1.0-alpha.10';
    const remaining = mixed.filter(r => r.tag_name !== `myco/v${current}`);
    expect(selectChannelRelease(remaining, 'alpha', { asset, currentVersion: current })).toBeNull();
    expect(await resolveMycoBinaryUpdateRefs('alpha', { fetchReleases: async () => remaining, targetTriple: () => triple }, current)).toEqual({ refs: null });
    const check = await resolveMycoPackageCheck(current, 'alpha', current, async () => Response.json(remaining));
    expect(check).toMatchObject({ latest_version: current, update_available: false, revert_available: false, staying_put: true });
  });
  it('a 1.4 updater cannot select a 2.x build', async () => {
    const releases = [release('1.4.8'), ...mixed];
    expect((await resolveMycoBinaryUpdateRefs('alpha', { fetchReleases: async () => releases, targetTriple: () => triple }, '1.4.8')).refs?.targetVersion).toBe('1.4.8');
    const check = await resolveMycoPackageCheck('1.4.8', 'beta', '1.4.8', async () => Response.json(releases));
    expect(check.update_available).toBe(false);
    expect(check.latest_version).toBe('1.4.8');
  });
});
