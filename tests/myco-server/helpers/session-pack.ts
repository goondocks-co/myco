import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { claimSessionPack, sessionPacks } from '@myco-server-worker/db/sessions/session-packs.js';
import { RAW_RETENTION_DEFAULT_DAYS } from '@myco-server-worker/ingest/retention.js';
import { captureDocumentTranscript } from './document-stores.js';
import { MIN, ran, reply, tx, user } from './document-publication.js';
import { memoryBlobStore, publishFixtureDocuments } from './fixtures.js';

export const received = Date.UTC(2026, 0, 1);
const DAY = 24 * 60 * MIN;
export const claimAt = received + RAW_RETENTION_DEFAULT_DAYS * DAY;
export const session = 'pack-session';

export async function sessionPackFixture(db: RelationalStore, project = 'project') {
  const key = { project_id: project, session_id: session };
  const initial = user('turn', 'first prompt') + ran('first') + reply('first reply');
  const blobs = memoryBlobStore();
  const capture = (text: string, at: number, base = 0) => captureDocumentTranscript(db, blobs, session, tx, text, at, base, 'codex', project);
  const env = await capture(initial, received);
  const publish = (at: number) => publishFixtureDocuments(env, at + 20 * MIN);
  await publish(received);
  const cursor = (await sessionPacks.state(db))!;
  const { page: [candidate] } = await sessionPacks.candidatesAfter(db, cursor, received);
  const [observed] = await sessionPacks.eligibility(db, [key], received);
  return {
    db, key, env, blobs, observed: observed!, cursor, candidate: candidate!,
    claim: (now = claimAt) => claimSessionPack(db, { observed: observed!, now, cursor, through: candidate! }),
    append: async () => {
      await capture(user('turn2', 'next prompt') + ran('next') + reply('next reply'), claimAt, new TextEncoder().encode(initial).length);
      await publish(claimAt);
    },
  };
}
