import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { SESSION_PACK_FORMAT } from '../../packages/myco-server/src/constants.js';
import {
  decodePart, encodePart, manifestDigest, type SessionPackRow,
} from '../../packages/myco-server/src/core/session-pack-codec.js';

const binding = { project: 'project', session: 'session', generation: 7, revision: 3, pack: 'pack', part: 0 };
const header = '["myco-session-pack",1,{"project":"project","session":"session","generation":7,"revision":3,"pack":"pack","part":0}]';
const total = ['t', 'a', 2, 1] as const;
const entry = ['e', 'a', 'error', 'é', 2, 1, 42, null] as const;
const body = (bytes: Uint8Array) => new Response(Uint8Array.from(bytes)).body!;
const digest = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('round-trips exact row values in database key order and binds every header field', async () => {
  const ordered: SessionPackRow[] = [
    total, entry, ['e', 'a', 'tool', 'a', 1, 0, 43, ''], ['e', 'a', 'tool', 'z', 4, 2, 44, 'quote"\n🐾'],
    ['t', '\uE000', 4, 0], ['e', '🐾', 'tool', 'b', 3, 0, 45, null],
  ];
  const encoded = (await encodePart(binding, [...ordered].reverse()))!;
  const ndjson = gunzipSync(encoded.bytes);
  expect(ndjson.toString('utf8')).toBe([header, ...ordered.map(row => JSON.stringify(row)), ''].join('\n'));
  expect(encoded).toMatchObject({
    blobKey: digest(encoded.bytes), storedBytes: encoded.bytes.length, decodedBytes: ndjson.length, decodedDigest: digest(ndjson),
    entryRows: 4, totalRows: 2, firstKey: '["a"]', lastKey: '["🐾","tool","b"]',
  });
  const decoded = await decodePart(binding, body(encoded.bytes));
  expect(decoded.rows).toEqual(ordered);
  expect(decoded.decodedDigest).toBe(encoded.decodedDigest);
  for (const change of [{ project: 'other' }, { session: 'other' }, { generation: 8 }, { revision: 4 }, { pack: 'other' }, { part: 1 }]) {
    await expect(decodePart({ ...binding, ...change }, body(encoded.bytes))).rejects.toThrow('session_pack_header_mismatch');
  }
  await expect(decodePart(binding, body(gzipSync(header.replace(',1,', ',2,') + '\n' + JSON.stringify(total) + '\n'))))
    .rejects.toThrow('session_pack_header_mismatch');
});

test('counts UTF-8 bytes at the part boundary and isolates an oversized row', async () => {
  const oversized = ['e', 'b', 'tool', 'b', 1, 0, 44, '🐾'.repeat(40)] as const;
  const tail = ['t', 'c', 0, 0] as const;
  const byteCap = Buffer.byteLength(`${header}\n${JSON.stringify(total)}\n${JSON.stringify(entry)}\n`);
  const parts = [
    (await encodePart(binding, [tail, total, oversized, entry], byteCap))!,
    (await encodePart({ ...binding, part: 1 }, [tail, oversized], byteCap))!,
    (await encodePart({ ...binding, part: 2 }, [tail], byteCap))!,
  ];
  expect(parts.map(part => [part.part, part.firstKey, part.lastKey, part.entryRows, part.totalRows])).toEqual([
    [0, '["a"]', '["a","error","é"]', 1, 1],
    [1, '["b","tool","b"]', '["b","tool","b"]', 1, 0],
    [2, '["c"]', '["c"]', 0, 1],
  ]);
  expect(parts[0]!.decodedBytes).toBe(byteCap);
  expect(parts[1]!.decodedBytes).toBeGreaterThan(byteCap);
  expect(parts[2]!.decodedBytes).toBeLessThan(byteCap);
  const decodedRows: SessionPackRow[][] = [];
  for (const part of parts) {
    const expected = { ...binding, part: part.part };
    const decoded = await decodePart(expected, body(part.bytes));
    decodedRows.push(decoded.rows);
    expect((await encodePart(expected, decoded.rows, byteCap))?.decodedDigest).toBe(part.decodedDigest);
  }
  expect(decodedRows).toEqual([[total, entry], [oversized], [tail]]);
  expect((await encodePart(binding, [total, entry], byteCap - 1))?.lastKey).toBe('["a"]');
  expect(await encodePart(binding, [])).toBeNull();
});

test('refuses unsafe integers and malformed or unordered stored rows', async () => {
  const unsafe = ['e', 'a', 'tool', 'bad', Number.MAX_SAFE_INTEGER + 1, 0, 43, null] as const;
  await expect(encodePart(binding, [total, unsafe], 1)).rejects.toThrow('session_pack_unsafe_integer');
  await expect(decodePart(binding, body(gzipSync(`${header}\n${JSON.stringify(unsafe)}\n`))))
    .rejects.toThrow('session_pack_unsafe_integer');
  await expect(decodePart(binding, body(gzipSync(`${header}\n["e","a","tool","bad",1,0,43,false]\n`))))
    .rejects.toThrow('session_pack_invalid_row');
  await expect(decodePart(binding, body(gzipSync(`${header}\n${JSON.stringify(entry)}\n${JSON.stringify(total)}\n`))))
    .rejects.toThrow('session_pack_row_order');
});

test('hashes the canonical manifest tuple and commits to every part field', async () => {
  const part = {
    part: 0, blobKey: 'stored', storedBytes: 100, decodedBytes: 200, decodedDigest: 'decoded',
    entryRows: 7, totalRows: 3, firstKey: 'first', lastKey: 'last',
  };
  const counts = { entryRows: 7, totalRows: 3 };
  const baseline = await manifestDigest(binding, counts, [part]);
  expect(baseline).toBe(digest(JSON.stringify([
    SESSION_PACK_FORMAT, 'project', 'session', 7, 3, 'pack', 7, 3,
    [[0, 'stored', 100, 200, 'decoded', 7, 3, 'first', 'last']],
  ])));
  for (const [key, value] of Object.entries(part)) {
    const changed = typeof value === 'number' ? value + 1 : value + '!';
    expect(await manifestDigest(binding, counts, [{ ...part, [key]: changed }])).not.toBe(baseline);
  }
  const next = { ...part, part: 1 };
  expect(await manifestDigest(binding, counts, [next, part])).toBe(await manifestDigest(binding, counts, [part, next]));
});
