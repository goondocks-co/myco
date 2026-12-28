import { expect, it } from 'bun:test';
import { learningHolds } from '@myco-server-worker/db/learning/hold.js';
import { archiveRawSources } from '@myco-server-worker/core/raw-archive.js';
import { documentTurnInput } from '@myco-server-worker/content/turn-material.js';
import { publishDocuments } from '@myco-server-worker/ingest/publish.js';
import { tombstoneSession } from './helpers/session-deletion.js';
import { withDocumentStores, captureDocumentSession } from './helpers/document-stores.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { memoryBlobStore, recordingLimiter, uuid } from './helpers/fixtures.js';

const NOW = 4_000_000_000_000;

it('holds unpublished sessions and archives live unlearned source without losing card material on both stores', async () => {
  await withDocumentStores(async db => {
    const env = serverEnvFromBindings({ MYCO_DB: db, BUCKET: memoryBlobStore(),
      SOURCE_LIMIT: recordingLimiter(), TOKEN_LIMIT: recordingLimiter() });
    await db.prepare("INSERT INTO deployment_settings(leaf,value,updated_at,updated_by) VALUES('agent.scheduled_tasks_enabled','true',1,'owner')").run();
    await captureDocumentSession(db);
    await captureDocumentSession(db, 'other');
    expect(await learningHolds(db, 'project', 'session')).toBe(true);
    for (let pass = 0; pass < 6; pass++) await archiveRawSources(env, NOW,30);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM events WHERE payload_format='archived'").first()).toEqual({ n: 0 });
    await publishDocuments(env, NOW, { calls: 500, deadline: Date.now() + 60000, clock: Date.now });
    expect(await learningHolds(db, 'project', 'session')).toBe(false);
    expect(await db.prepare("SELECT pending_cards FROM learning_sessions WHERE project_id='project'").first()).toEqual({ pending_cards: 1 });
    const material = await documentTurnInput(env, 'project', 'session', uuid(20));
    expect(material).not.toBeNull();
    for (let pass = 0; pass < 8; pass++) await archiveRawSources(env, NOW,30);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM events WHERE payload_format='inline'").first()).toEqual({ n: 0 });
    expect(await documentTurnInput(env, 'project', 'session', uuid(20))).toEqual(material);
    await db.prepare("UPDATE session_documents SET state='convert' WHERE project_id='other'").run();
    expect(await learningHolds(db, 'other', 'session')).toBe(true);
    expect(await learningHolds(db, 'project', 'session')).toBe(false);
    await tombstoneSession(env, { projectId: 'other' }, 'session', 'owner', NOW + 1);
    expect(await learningHolds(db, 'other', 'session')).toBe(false);
  });
});

