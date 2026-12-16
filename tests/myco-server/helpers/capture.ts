import { authorizeOperation, toolDecisions, type ProtocolAdmission } from '@myco-server-worker/auth/authorization.js';
import { protocolContext } from '@myco-server-worker/mcp/context.js';
import type { SessionOperation } from '@myco-server-worker/auth/operation-handler.js';
import type { ContentStore, RelationalStore, ServerEnv } from '@myco-server-worker/core/adapters.js';
import { ingestEvent as ingest, planEventWrite as plan, type IngestContext } from '@myco-server-worker/ingest/events.js';
import { storeUpload } from '@myco-server-worker/ingest/blobs.js';
import { uploadSettlement } from '@myco-server-worker/db/storage/object-lifecycle.js';
import { sha256HexOf, utf8 } from '@myco-server-worker/hash.js';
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
/** Stores `content` as an upload of `member`'s and answers its key. */
export async function uploadBlob(env: Fixture, { projectId, tokenId, now }: Pick<IngestContext, 'projectId' | 'tokenId' | 'now'>, content: string | Uint8Array<ArrayBuffer>, mediaType = 'text/plain'): Promise<string> {
  const bytes = typeof content === 'string' ? utf8(content) : content, key = await sha256HexOf(bytes);
  const result = await storeUpload({ ...env, settle: uploadSettlement(env.db) }, { projectId, tokenId, memberId: 'member', now, clock: () => now },
    { key, mediaType, contentLength: bytes.byteLength, body: new Response(bytes).body });
  if (result?.stored !== true) throw new Error(`fixture upload refused: ${JSON.stringify(result)}`);
  return key;
}
export const publishDocuments = (env: Fixture, now: number, limits: Parameters<typeof publish>[2]) => publish(capture(env.db, env), now, limits);

/** Whom the pipeline admitted to speak MCP over the store `env` holds. `projectId` is the default their request named. */
export const asCaller = (env: Pick<ServerEnv, 'db'>, principal: ProtocolAdmission['principal'], { projectId, now, clock = () => now }: { projectId?: string; now: number; clock?: () => number }) =>
  protocolContext(env as ServerEnv, { principal, decisions: toolDecisions(env.db, principal) }, { projectId, now, clock });

type Served = Pick<SessionOperation, 'declaration' | 'invoke'>;
/** A machine's request served as the pipeline serves it: decided on the store `env` holds, then run under that decision. */
export async function askAsMachine(operation: Served, env: Partial<ServerEnv>, { projectId, memberId, machineId, tokenId, now }: Pick<IngestContext, 'projectId' | 'machineId' | 'tokenId' | 'now'> & { memberId: string }, body: object): Promise<Response> {
  const decision = await authorizeOperation(env.db, operation.declaration, { kind: 'member', memberId, machineId, tokenId }, { projectId, body: { ...body } }, now);
  if (decision.kind !== 'authorized') throw new Error(decision.code);
  return operation.invoke(decision, { env, now, form: 'object', body } as never, () => now);
}
