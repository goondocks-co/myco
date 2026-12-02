import { afterAll, expect, test } from 'bun:test';
import { tombstoneSession } from '@myco-server-worker/core/tombstones.js';
import { deletionProgress } from '@myco-server-worker/db/sessions/deletion.js';
import { sessionPacks } from '@myco-server-worker/db/sessions/session-packs.js';
import { documentFileStores } from './helpers/document-stores.js';
import { one } from './helpers/document-publication.js';
import { drainSessionDeletions } from './helpers/session-deletion.js';
import { claimAt, received, session, sessionPackFixture } from './helpers/session-pack.js';

const stores = documentFileStores(5);
afterAll(() => stores.close());

for (const [fact, breakFact] of [
  ['E1 recent receipt and legacy forever', async ({ db, claim }: Awaited<ReturnType<typeof sessionPackFixture>>) => {
    expect(await claim(claimAt - 1)).toMatchObject({ status: 'refused', code: 'session_pack_ineligible' });
    await db.prepare("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('retention.transcripts','0',0,'owner')").run();
  }],
  ['E3 incomplete publication', async ({ db }: Awaited<ReturnType<typeof sessionPackFixture>>) => {
    await db.prepare('UPDATE transcript_publication SET published_offset=0').run();
  }],
] as const) {
  test(`claim refuses ${fact} and leaves the session unclaimed`, () => stores(async (db, target) => {
    const fixture = await sessionPackFixture(db);
    await breakFact(fixture);
    expect(await fixture.claim(), target).toMatchObject({ status: 'refused', code: 'session_pack_ineligible' });
    expect(await one(db, 'SELECT pack_id FROM session_packs'), target).toBeNull();
    expect(await sessionPacks.state(db), target).toEqual(fixture.cursor);
  }));
}

test('publication invalidates a producing pack and moves its count to stale', () => stores(async (db, target) => {
  const fixture = await sessionPackFixture(db);
  const result = await fixture.claim();
  expect(result, target).toMatchObject({ status: 'claimed', pack: { generation: fixture.observed.generation, transition_revision: 1 } });
  if (result.status !== 'claimed') throw new Error(`fixture claim refused: ${result.code}`);
  expect(await one(db, 'SELECT pack_id,revision,temperature FROM session_temperature'), target)
    .toEqual({ pack_id: result.pack.pack_id, revision: 1, temperature: 'hot' });
  expect(await fixture.claim(), target).toMatchObject({ status: 'refused', code: 'session_pack_ineligible' });
  expect(await sessionPacks.state(db), target).toMatchObject({ cursor_received: received, cursor_project: fixture.key.project_id, cursor_session: session, revision: 1 });
  expect(await sessionPacks.totals(db), target).toContainEqual({ kind: 'pack', state: 'producing', count: 1 });
  await fixture.append();
  expect(await sessionPacks.workPage(db), target).toMatchObject([{ stale: 1, stale_reason: 'write' }]);
  expect(await sessionPacks.totals(db), target).toEqual(expect.arrayContaining([
    { kind: 'pack', state: 'stale', count: 1 }, { kind: 'pack', state: 'producing', count: 0 },
  ]));
}));

test('a document generation move invalidates a claimed pack', () => stores(async (db, target) => {
  const { claim } = await sessionPackFixture(db);
  expect(await claim(), target).toMatchObject({ status: 'claimed' });
  await db.prepare('UPDATE session_documents SET generation=generation+1').run();
  expect(await sessionPacks.workPage(db), target).toMatchObject([{ stale: 1, stale_reason: 'generation' }]);
}));

test('session deletion removes a claimed pack, its part and its transition', () => stores(async (db, target) => {
  const { claim, env, key } = await sessionPackFixture(db);
  const result = await claim();
  if (result.status !== 'claimed') throw new Error(`fixture claim refused: ${result.code}`);
  await db.prepare(`INSERT INTO session_pack_parts(project_id,pack_id,part_no,session_id,blob_key,source_id,stored_bytes,decoded_bytes,
    decoded_digest,entry_rows,total_rows,first_key,last_key,last_owner,state) VALUES(?,?,0,?,'object','source',1,1,'digest',1,1,'first','last','owner','uploading')`)
    .bind(key.project_id, result.pack.pack_id, session).run();
  await tombstoneSession(env, { projectId: key.project_id }, session, 'owner', claimAt);
  await drainSessionDeletions(env, claimAt);
  expect(await deletionProgress(db, key.project_id, session, claimAt), target).toMatchObject({ state: 'complete' });
  for (const table of ['session_packs', 'session_pack_parts', 'session_temperature']) {
    expect(await one(db, `SELECT * FROM ${table}`), `${target} ${table}`).toBeNull();
  }
}));
