import type { ContentStore, RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { ingestEvent as ingest, planEventWrite as plan, type IngestContext } from '@myco-server-worker/ingest/events.js';
import { publishDocuments as publish } from '@myco-server-worker/ingest/publish.js';
import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { memoryBlobStore } from './memory-blob-store.js';

/** Bare storage fixtures have no configured key. A fixture with sealed rows supplies its own handle. */
type Fixture = ContentStore & Partial<Pick<ServerEnv, 'wrappingKey'>>;
const keyless = wrappingKeyFromText(async () => undefined, 'keyless fixture');
const capture = (db: RelationalStore, env?: Fixture) => ({
  ...env, db, blobs: env?.blobs ?? memoryBlobStore(), wrappingKey: env?.wrappingKey ?? keyless,
});

export const ingestEvent = (db: RelationalStore, ctx: IngestContext, body: unknown, env?: Fixture) => ingest(capture(db, env), ctx, body);
export const planEventWrite = (db: RelationalStore, ctx: IngestContext, body: unknown, env?: Fixture) => plan(capture(db, env), ctx, body);
export const publishDocuments = (env: Fixture, now: number, limits: Parameters<typeof publish>[2]) => publish(capture(env.db, env), now, limits);
