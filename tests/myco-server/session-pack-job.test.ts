import { afterAll, expect, test } from 'bun:test';
import { retireSessionPacks } from '@myco-server-worker/core/session-pack.js';
import { RELEASE_PAGE } from '@myco-server-worker/db/storage/release-queue.js';
import { one } from './helpers/document-publication.js';
import { documentFileStores } from './helpers/document-stores.js';
import { idleAt, seedLegacyPack, sessionPackFixture } from './helpers/session-pack.js';

const stores = documentFileStores(2);
afterAll(() => stores.close());

test('retirement drains existing packs in every state and records each registered object for release', () => stores(async (db, target) => {
  const fixture = await sessionPackFixture(db);
  const keys = [];
  for (const state of ['producing', 'produced', 'verified', 'restored', 'stale'] as const) {
    const pack = await seedLegacyPack(fixture, {
      session: state, state: state === 'stale' ? 'verified' : state, stale: state === 'stale',
      partCount: state === 'producing' ? RELEASE_PAGE + 1 : 1,
    });
    keys.push(...pack.keys);
  }

  const first = await retireSessionPacks(fixture.env, idleAt);
  expect(first.more, target).toBe(true);
  expect(await one(db, "SELECT pack_id FROM session_temperature WHERE session_id='producing'"), target)
    .toEqual({ pack_id: 'legacy-producing' });

  let changed = first.changed;
  for (let pass = 1; pass < 5; pass++) {
    const result = await retireSessionPacks(fixture.env, idleAt + pass);
    changed += result.changed;
    if (!result.more) break;
  }
  expect(changed, target).toBe(5);
  expect(await retireSessionPacks(fixture.env, idleAt + 5), target).toEqual({ changed: 0, more: false });
  expect(await one(db, 'SELECT pack_id FROM session_packs'), target).toBeNull();
  expect(await one(db, 'SELECT part_no FROM session_pack_parts'), target).toBeNull();
  expect(await one(db, "SELECT key FROM registered_content_proofs WHERE source_kind='session-pack'"), target).toBeNull();
  expect(await one(db, "SELECT session_id FROM session_temperature WHERE temperature<>'hot' OR pack_id IS NOT NULL"), target).toBeNull();
  const release = await db.prepare('SELECT key FROM blob_release_candidates ORDER BY key').all<{ key: string }>();
  expect(release.results.map(row => row.key), target).toEqual(keys.sort());
}));
