import { describe, expect, it } from 'bun:test';
import type { BlobStore } from '@myco-server-worker/core/adapters.js';
import { readStoredObject } from '@myco-server-worker/core/stored-object.js';

const CHUNK = 1024;

/** A body of 1 KiB chunks pulled only on read, recording what it delivered and whether its consumer cancelled it. */
function body(totalBytes: number, opts: { failAfterBytes?: number } = {}) {
  const state = { sent: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (opts.failAfterBytes !== undefined && state.sent >= opts.failAfterBytes) return c.error(new Error('storage read failed'));
      if (state.sent >= totalBytes) return c.close();
      const size = Math.min(CHUNK, totalBytes - state.sent);
      state.sent += size;
      c.enqueue(new Uint8Array(size).fill(0x62));
    },
    cancel() { state.cancelled = true; },
  }, { highWaterMark: 0 });
  return { stream, state };
}

/** A store holding one object whose reported size and delivered body are chosen independently. */
const storeOf = (object: { size: number; stream: ReadableStream<Uint8Array> } | null): BlobStore => ({
  head: async () => (object === null ? null : { size: object.size }),
  get: async () => (object === null ? null : { size: object.size, body: object.stream }),
  put: async () => { throw new Error('read-only fixture'); },
  delete: async () => { throw new Error('read-only fixture'); },
  list: async () => ({ objects: [], truncated: false }),
});

describe('reading a stored object of known size', () => {
  it('stops reading a body that delivers more than its reported size, then cancels and releases it', async () => {
    const { stream, state } = body(64 * CHUNK);
    expect(await readStoredObject(storeOf({ size: 8 * CHUNK, stream }), 'k', 8 * CHUNK)).toEqual({ kind: 'size_mismatch' });
    expect({ sent: state.sent, cancelled: state.cancelled, locked: stream.locked }).toEqual({ sent: 9 * CHUNK, cancelled: true, locked: false });
  });

  it('refuses a body that ends short of its reported size and releases it', async () => {
    const { stream } = body(3 * CHUNK);
    expect(await readStoredObject(storeOf({ size: 4 * CHUNK, stream }), 'k', 4 * CHUNK)).toEqual({ kind: 'size_mismatch' });
    expect(stream.locked).toBe(false);
  });
});
