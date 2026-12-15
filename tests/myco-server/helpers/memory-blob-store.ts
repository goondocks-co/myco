import type { BlobStore, StoredObject } from '@myco-server-worker/core/adapters.js';
import { sha256HexOf } from '@myco-server-worker/hash.js';

export interface MemoryBlobStore extends BlobStore {
  objects: Map<string, { size: number; contentType?: string; bytes: Uint8Array }>;
  /** When each object's bytes landed, read back by `list`. */
  uploads: Map<string, Date>;
  puts: string[];
  heads: string[];
  deletes: string[];
  /** Every read, with the byte it asked to start from. */
  gets: Array<{ key: string; offset: number }>;
  /** When set, the next put throws an error with this message. */
  failNextPut: string | null;
  /**
   * Record an object as already stored, without a put. `head` answers with the
   * declared `size` and `get` streams `bytes`, which default to none: a
   * declared size with no bytes stands for an object too large to hold here,
   * and drives a route that trusts the store's reported size. A case that also
   * reads the object back passes the bytes.
   */
  seed(key: string, object: { size: number; contentType?: string; bytes?: Uint8Array; uploaded?: Date }): void;
}

/** An in-memory blob store: `put` reads the stream to its end, verifies the declared digest and length like R2, and records the object; `head` answers from memory; `delete` removes the object. */
export function memoryBlobStore(): MemoryBlobStore {
  const store: MemoryBlobStore = {
    objects: new Map(),
    uploads: new Map(),
    puts: [],
    heads: [],
    deletes: [],
    gets: [],
    failNextPut: null,
    async head(key) {
      store.heads.push(key);
      const o = store.objects.get(key);
      return o ? ({ size: o.size } satisfies StoredObject) : null;
    },
    async ensureDurable(key) { return store.objects.has(key); },
    async get(key, options) {
      store.gets.push({ key, offset: options?.range?.offset ?? 0 });
      const o = store.objects.get(key);
      if (!o) return null;
      const from = options?.range?.offset ?? 0;
      const bytes = o.bytes.subarray(from, options?.range?.length === undefined ? undefined : from + options.range.length);
      return {
        size: o.size,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(bytes);
            controller.close();
          },
        }),
      };
    },
    async put(key, value, options) {
      store.puts.push(key);
      if (store.failNextPut) { const m = store.failNextPut; store.failNextPut = null; throw new Error(m); }
      const bytes = value ? new Uint8Array(await new Response(value).arrayBuffer()) : new Uint8Array(0);
      if (options?.sha256 && (await sha256HexOf(bytes)) !== options.sha256) {
        throw new Error('put: The SHA-256 checksum you specified did not match what we received. (10037)');
      }
      store.objects.set(key, { size: bytes.byteLength, contentType: options?.httpMetadata?.contentType, bytes });
      store.uploads.set(key, new Date());
      return { size: bytes.byteLength, durable: true };
    },
    async delete(key) {
      store.deletes.push(key);
      store.objects.delete(key);
    },
    async list({ limit, startAfter = '' }) {
      const objects = [...store.objects.entries()].filter(([key]) => key > startAfter).sort(([a], [b]) => (a < b ? -1 : 1));
      return { objects: objects.slice(0, limit).map(([key]) => ({ key, uploaded: store.uploads.get(key) ?? new Date() })), truncated: objects.length > limit };
    },
    seed(key, object) {
      store.objects.set(key, { size: object.size, contentType: object.contentType, bytes: object.bytes ?? new Uint8Array(0) });
      store.uploads.set(key, object.uploaded ?? new Date());
    },
  };
  return store;
}
