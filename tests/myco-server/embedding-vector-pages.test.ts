import { describe, expect, test } from 'bun:test';
import { reconcileHubness } from '@myco-server-worker/core/embedding/hubness.js';
import { VECTOR_LOST_MS } from '@myco-server-worker/core/embedding/provider.js';
import { OBJECT_PUT_IN_FLIGHT_MS } from '@myco-server-worker/constants.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { beginVectorPage, reclaimVectorPages, VECTOR_PAGE } from '@myco-server-worker/db/embeddings/vector-pages.js';
import { prepareEmbeddingDue } from '@myco-server-worker/db/embeddings/work.js';
import { memoryBlobStore } from './helpers/fixtures.js';
import { withEmbeddingStore } from './helpers/embedding-work-store.js';
import { addSpores, context, count, dropReceipts, ids, inlineBytes, MODEL, NOW, pageKeys, refusingPuts, results, retireWithoutReading, settle, unverifiedVectorPage } from './embedding-vector-page-fixture.js';

for (const target of ['native', 'd1'] as const) {
  describe(`calibration vector pages (${target})`, () => {
    if (target === 'd1') test('a page that does not verify leaves every row holding its bytes, and is released once it cannot be in flight', () => unverifiedVectorPage(target), 60_000);

    test('a page still gone after the wait is lost, and the model is rebuilt exactly from the vector store', async () => {
      let control: unknown;
      await withEmbeddingStore(target, async (db) => {
        const blobs = memoryBlobStore();
        await addSpores(db, ids(0, 61));
        await settle(db, blobs);
        control = await results(db);
      });
      await withEmbeddingStore(target, async (db) => {
        const blobs = memoryBlobStore();
        await addSpores(db, ids(0, 60));
        await settle(db, blobs);
        await addSpores(db, ids(60, 61));
        const [key] = await pageKeys(db);
        blobs.objects.delete(key!);
        expect((await settle(db, blobs)).phase).toBe('vector-page');
        expect(await count(db, 'embedding_vector_pages WHERE missing_at IS NOT NULL')).toBe(1);
        const later = NOW + VECTOR_LOST_MS;
        await settle(db, blobs, later);
        expect(await results(db)).toEqual(control as Awaited<ReturnType<typeof results>>);
      });
    }, 120_000);

    for (const [who, projectId, modelKey] of [['the same model', 'p', MODEL], ['another Project', 'q', 'other']] as const) {
      test(`a sealer whose page was released and replaced for ${who} clears no row against an object it did not verify`, async () => {
        await withEmbeddingStore(target, async (db) => {
          const blobs = memoryBlobStore();
          await addSpores(db, ids(0, 60));
          await settle(db, refusingPuts());
          await reclaimVectorPages(db, 'p', NOW, NOW);
          const held = await inlineBytes(db);
          const put = blobs.put.bind(blobs);
          let replacement = 0;
          blobs.put = async (key, value, options) => {
            blobs.put = put;
            await reclaimVectorPages(db, 'p', NOW, NOW + OBJECT_PUT_IN_FLIGHT_MS);
            replacement = await beginVectorPage(db, projectId, modelKey, `vector-pages/${projectId}/not-yet-written`, options!.size!, NOW + OBJECT_PUT_IN_FLIGHT_MS);
            return put(key, value, options);
          };
          expect(await reconcileHubness(context(db, blobs), 'p', NOW)).toEqual({ phase: 'hubness', processed: 0 });
          expect(await inlineBytes(db)).toEqual(held);
          expect(await count(db, 'embedding_hubness_members WHERE page_id IS NOT NULL')).toBe(0);
          expect(await db.prepare('SELECT state,live FROM embedding_vector_pages WHERE page_id=?').bind(replacement).first()).toEqual({ state: VECTOR_PAGE.writing, live: 0 });
        });
      }, 120_000);
    }

    test('a page row holding the same id under another object is never sealed in its place', async () => {
      await withEmbeddingStore(target, async (db) => {
        const blobs = memoryBlobStore();
        await addSpores(db, ids(0, 60));
        await settle(db, refusingPuts());
        await reclaimVectorPages(db, 'p', NOW, NOW);
        const held = await inlineBytes(db);
        const put = blobs.put.bind(blobs);
        blobs.put = async (key, value, options) => {
          blobs.put = put;
          const { page_id } = (await db.prepare('SELECT page_id FROM embedding_vector_pages').first<{ page_id: number }>())!;
          await db.prepare('DELETE FROM embedding_vector_pages WHERE page_id=?').bind(page_id).run();
          await db.prepare("INSERT INTO embedding_vector_pages(page_id,project_id,model_key,object_key,size,created_at) VALUES(?,'p',?,'vector-pages/p/other',1,?)").bind(page_id, MODEL, NOW).run();
          return put(key, value, options);
        };
        expect((await reconcileHubness(context(db, blobs), 'p', NOW)).processed).toBe(0);
        expect(await inlineBytes(db)).toEqual(held);
        expect(await count(db, "embedding_vector_pages WHERE object_key='vector-pages/p/other' AND state=0 AND live=0")).toBe(1);
      });
    }, 120_000);

    test('a released page id is never given to a later page', async () => {
      await withEmbeddingStore(target, async (db) => {
        const first = await beginVectorPage(db, 'p', MODEL, 'vector-pages/p/first', 1, NOW);
        expect(await reclaimVectorPages(db, 'p', NOW, NOW)).toBe(1);
        expect(await beginVectorPage(db, 'p', MODEL, 'vector-pages/p/second', 1, NOW)).toBeGreaterThan(first);
      });
    }, 120_000);

    test('an object landing after its released page was already deleted goes back to the release owner', async () => {
      await withEmbeddingStore(target, async (db) => {
        const blobs = memoryBlobStore();
        await addSpores(db, ids(0, 60));
        await settle(db, refusingPuts());
        await reclaimVectorPages(db, 'p', NOW, NOW);
        const put = blobs.put.bind(blobs);
        let written = '';
        blobs.put = async (key, value, options) => {
          blobs.put = put;
          written = key;
          await reclaimVectorPages(db, 'p', NOW, NOW + OBJECT_PUT_IN_FLIGHT_MS);
          await drainObjectReleases({ releaseRetention: 'journal-due', db, blobs }, NOW + 2 * OBJECT_PUT_IN_FLIGHT_MS);
          return put(key, value, options);
        };
        expect((await reconcileHubness(context(db, blobs), 'p', NOW)).processed).toBe(0);
        expect(blobs.objects.has(written)).toBe(true);
        expect(await count(db, `object_releases WHERE physical='${written}'`)).toBe(1);
        await drainObjectReleases({ releaseRetention: 'journal-due', db, blobs }, NOW + 3 * OBJECT_PUT_IN_FLIGHT_MS);
        expect(blobs.objects.has(written)).toBe(false);
      });
    }, 120_000);

    test('every member departing retires the memberships and releases their pages, with no distance computed', async () => {
      await withEmbeddingStore(target, async (db) => {
        const blobs = memoryBlobStore();
        await addSpores(db, ids(0, 60));
        await settle(db, blobs);
        const [key] = await pageKeys(db);
        await dropReceipts(db, ids(0, 60));
        await retireWithoutReading(db, blobs, MODEL);
        expect(await count(db, 'embedding_hubness_members')).toBe(0);
        expect(await count(db, `object_releases WHERE physical='${key}'`)).toBe(1);
      });
    }, 120_000);

    for (const current of [0, 1]) {
      test(`a new model with ${current} current vectors retires the old model's members and pages, with no distance computed`, async () => {
        await withEmbeddingStore(target, async (db) => {
          const blobs = memoryBlobStore();
          await addSpores(db, ids(0, 60));
          await settle(db, blobs);
          const [key] = await pageKeys(db);
          if (current === 1) {
            await db.prepare(`INSERT INTO embedding_receipts(project_id,model_key,id,type,record_id,revision,ready,updated_at)
              SELECT project_id,'new',record_id,type,record_id,revision,1,1 FROM embedding_versions WHERE project_id='p' AND record_id='s0000'`).run();
            while ((await prepareEmbeddingDue(db, 'p', 'new')).more);
          }
          await retireWithoutReading(db, blobs, 'new');
          expect(await count(db, 'embedding_hubness_members')).toBe(0);
          expect(await count(db, `object_releases WHERE physical='${key}'`)).toBe(1);
        });
      }, 120_000);
    }

    test('a late upload whose verification fails is still handed to the release owner', async () => {
      await withEmbeddingStore(target, async (db) => {
        const blobs = memoryBlobStore();
        await addSpores(db, ids(0, 60));
        await settle(db, refusingPuts());
        await reclaimVectorPages(db, 'p', NOW, NOW);
        await drainObjectReleases({ releaseRetention: 'journal-due', db, blobs }, NOW + 2 * OBJECT_PUT_IN_FLIGHT_MS);
        const put = blobs.put.bind(blobs);
        const get = blobs.get.bind(blobs);
        let written = '';
        blobs.put = async (key, value, options) => {
          blobs.put = put;
          written = key;
          await reclaimVectorPages(db, 'p', NOW, NOW + OBJECT_PUT_IN_FLIGHT_MS);
          await drainObjectReleases({ releaseRetention: 'journal-due', db, blobs }, NOW + 2 * OBJECT_PUT_IN_FLIGHT_MS);
          return put(key, value, options);
        };
        blobs.get = async () => { throw new Error('verification read interrupted'); };
        expect(await reconcileHubness(context(db, blobs), 'p', NOW)).toEqual({ phase: 'vector-page', processed: 0 });
        blobs.get = get;
        expect(await count(db, "object_releases WHERE physical='" + written + "'")).toBe(1);
        expect((await inlineBytes(db)).every((row) => row.vector !== '')).toBe(true);
        await drainObjectReleases({ releaseRetention: 'journal-due', db, blobs }, NOW + 4 * OBJECT_PUT_IN_FLIGHT_MS);
        expect(blobs.objects.has(written)).toBe(false);
      });
    }, 60_000);

  });
}
