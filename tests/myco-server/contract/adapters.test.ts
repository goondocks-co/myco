import { allocateOwnedFixture } from '../../support/owned-fixtures.js';
import { describe, it, expect } from 'bun:test';
import { trustedProxySourceOf } from '@myco-server-worker/platform/bun/source.js';
import { inProcessRateLimiter } from '@myco-server-worker/platform/bun/limiter.js';
import { diskBlobStore, sweepPartialObjects } from '@myco-server-worker/platform/bun/blobs.js';
import { chmodSync, mkdirSync, readdirSync, writeFileSync } from "../../support/fenced-fs.mjs";
import { setFixturePermissions } from '../../helpers/permission-fixture.js';
import { join } from 'node:path';

const withHeader = (name: string, value: string) => new Request('https://s/events', { headers: { [name]: value } });

describe('source identity behind a trusted proxy', () => {
  const identify = trustedProxySourceOf({ header: 'x-forwarded-for' });

  it('takes the address the trusted proxy observed, not the one the caller prepended', () => {
    // The common proxy configurations APPEND, so the left-most entry is caller-authored.
    expect(identify(withHeader('x-forwarded-for', 'ATTACKER-CHOSEN, 203.0.113.9'))).toBe('203.0.113.9');
    expect(identify(withHeader('x-forwarded-for', '203.0.113.9'))).toBe('203.0.113.9');
  });

  it('steps back exactly as many hops as the operator declares', () => {
    const behindTwo = trustedProxySourceOf({ header: 'x-forwarded-for', trustedHops: 2 });
    expect(behindTwo(withHeader('x-forwarded-for', '203.0.113.9, 10.0.0.1, 10.0.0.2'))).toBe('10.0.0.1');
  });

  it('yields no identity for text that is not an address, however long', () => {
    expect(identify(withHeader('x-forwarded-for', 'not-an-address'))).toBeNull();
    expect(identify(withHeader('x-forwarded-for', 'A'.repeat(8000)))).toBeNull();
    expect(identify(withHeader('x-forwarded-for', Array(64).fill('203.0.113.9').join(',')))).toBeNull();
  });
});

describe('the in-process rate limiter', () => {
  const at = { now: 0 };
  const limiter = (over: Partial<Parameters<typeof inProcessRateLimiter>[0]> = {}) =>
    inProcessRateLimiter({ limit: 5, periodMs: 1_000, now: () => at.now, ...over });
  const admitted = async (l: ReturnType<typeof limiter>, key: string, times: number) => {
    let count = 0;
    for (let i = 0; i < times; i++) if ((await l.limit({ key })).success) count += 1;
    return count;
  };

  it('admits the full allowance again after a quiet period, and never two across one boundary', async () => {
    at.now = 0;
    const l = limiter();
    at.now = 999;
    const before = await admitted(l, 'k', 10);
    expect(before).toBe(5);
    at.now = 1_001;
    expect(before + (await admitted(l, 'k', 10))).toBeLessThan(10);
    at.now = 3_500;
    expect(await admitted(l, 'k', 10)).toBe(5);
  });

  it('refuses rather than admits once the tracked key space is full', async () => {
    at.now = 0;
    const l = limiter({ maxKeys: 3 });
    const results = [];
    for (let i = 0; i < 5; i++) results.push((await l.limit({ key: `key-${i}` })).success);
    expect(results).toEqual([true, true, true, false, false]);
  });
});

describe('the disk blob store', () => {
  const root = () => allocateOwnedFixture('myco-blobstore-');

  it('refuses a key that escapes the store root instead of reporting it absent', async () => {
    const store = diskBlobStore(root());
    for (const key of ['../../escape', 'a/../../escape']) {
      await expect(store.head(key)).rejects.toThrow(/escapes the store root/);
      await expect(store.get(key)).rejects.toThrow(/escapes the store root/);
    }
  });

  it('raises a read fault rather than reporting the object absent', async () => {
    // Presenting a recoverable storage fault as "this object does not exist" is
    // indistinguishable from data loss on a surface whose job is preservation.
    if (process.getuid?.() === 0) return;
    const dir = root();
    const store = diskBlobStore(dir);
    mkdirSync(join(dir, 'proj_1'));
    writeFileSync(join(dir, 'proj_1', 'abc'), 'bytes');
    chmodSync(join(dir, 'proj_1'), 0o000);
    try {
      await expect(store.head('proj_1/abc')).rejects.toThrow();
    } finally {
      setFixturePermissions(join(dir, 'proj_1'), 0o700);
    }
  });

  it('reclaims temporary objects a killed process left behind, and nothing else', async () => {
    const dir = root();
    mkdirSync(join(dir, 'proj_1'), { recursive: true });
    writeFileSync(join(dir, 'proj_1', 'abc'), 'kept');
    writeFileSync(join(dir, 'proj_1', 'abc.11111111.partial'), 'stranded');
    expect(await sweepPartialObjects(dir)).toBe(1);
    expect(readdirSync(join(dir, 'proj_1'))).toEqual(['abc']);
  });
});
