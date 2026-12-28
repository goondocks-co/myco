/**
 * The inventory pass over a staged export: what it verifies before it decodes, what it resumes, what it refuses,
 * and that the identity it answers belongs to the bytes it verified.
 */
import { expect, it } from 'bun:test';

import {
  CHECKPOINT_STATEMENT_CHARS, continueInventory, INVENTORY_LIMITS, inventoryObjectOf, newInventoryProgress,
  type InventoryPorts, type InventoryProgress, type RecordedPart,
} from '@myco-server-worker/core/recovery-inventory.js';
import { tableColumns } from '@myco-server-worker/db/sql-statements.js';

const digestOf = async (bytes: Uint8Array): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', bytes as unknown as ArrayBuffer);
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, '0')).join('');
};

/** The tables the fixtures declare, as schema 41 declares them. */
const BLOBS_DDL = 'CREATE TABLE blobs (project_id TEXT NOT NULL, key TEXT NOT NULL, size INTEGER NOT NULL, media_type TEXT, PRIMARY KEY (project_id, key))';
const BACKUPS_DDL = 'CREATE TABLE backups (id TEXT PRIMARY KEY, key TEXT NOT NULL, created_at INTEGER NOT NULL, size_bytes INTEGER NOT NULL, counts_json TEXT NOT NULL, schema_version INTEGER NOT NULL, producer TEXT, pinned INTEGER NOT NULL DEFAULT 0, sha256 TEXT)';
const COLUMNS = { blobs: tableColumns(BLOBS_DDL)!, backups: tableColumns(BACKUPS_DDL)! };

/** Where a part sits in the staged export. */
const offsetOf = (parts: readonly RecordedPart[], upTo: number): number =>
  parts.slice(0, upTo).reduce((sum, part) => sum + part.bytes, 0);

/** A staged export in memory, cut into the parts a download records. */
async function staged(sql: string, partBytes: number) {
  const bytes = new TextEncoder().encode(sql);
  const parts: RecordedPart[] = [];
  for (let at = 0, part = 1; at < bytes.byteLength; at += partBytes, part += 1) {
    const slice = bytes.subarray(at, Math.min(at + partBytes, bytes.byteLength));
    parts.push({ part, bytes: slice.byteLength, sha256: await digestOf(slice) });
  }
  const store = { bytes, reads: [] as number[] };
  const ports: InventoryPorts = {
    now: () => 0,
    async readPart(_prefix, offset, count) { store.reads.push(offset); return store.bytes.subarray(offset, offset + count); },
    digest: (value) => digestOf(value),
  };
  return { ...store, parts, ports, sha256: await digestOf(bytes) };
}

const run = (held: Awaited<ReturnType<typeof staged>>, over: Partial<InventoryPorts> = {}, limits = INVENTORY_LIMITS, progress?: InventoryProgress) =>
  continueInventory(
    { prefix: 'staging/1', parts: held.parts, sqlBytes: held.bytes.byteLength, startedAt: 0, columns: COLUMNS, progress: progress ?? newInventoryProgress() },
    { ...held.ports, ...over }, { ...limits, maxPartsPerStep: 99 },
  );

const EXPORT = [
  'PRAGMA defer_foreign_keys=TRUE;',
  `${BLOBS_DDL};`,
  `${BACKUPS_DDL};`,
  'CREATE TABLE events (project_id TEXT NOT NULL, event_id TEXT NOT NULL, payload TEXT NOT NULL);',
  `INSERT INTO blobs VALUES('proj_1','${'a'.repeat(64)}',12,'text/plain');`,
  "INSERT INTO events VALUES('proj_1','ev_1','a prompt holding INSERT INTO blobs VALUES(0)');",
  `INSERT INTO blobs VALUES('proj_1','${'b'.repeat(64)}',34,'text/plain');`,
  "INSERT INTO backups VALUES('b1','backups/b1.jsonl',1789590000000,56,'{}',41,'myco',0,'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc');",
  "INSERT INTO backups VALUES('b2','backups/b2.jsonl',1789590000001,78,'{}',41,'myco',0,NULL);",
  '',
].join('\n');

it('reads a schema-41 backups row by the columns the schema declares', () => {
  const row = "INSERT INTO backups VALUES('b1','backups/b1.jsonl',1789590000000,56,'{}',41,'myco',0,'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc');";
  expect(inventoryObjectOf(row, COLUMNS)).toEqual({ key: 'backups/b1.jsonl', source: 'backups/b1.jsonl', bytes: 56, sha256: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' });
  // Without the schema's column order there is nothing to read the row by, and it is refused rather than guessed.
  expect(() => inventoryObjectOf(row, { blobs: COLUMNS.blobs })).toThrow();
});

it('refuses replaced bytes of the recorded length, before they reach either reader', async () => {
  const held = await staged(EXPORT, 96);
  const substituting: Partial<InventoryPorts> = {
    async readPart(_prefix, offset, count) {
      held.reads.push(offset);
      const bytes = held.bytes.subarray(offset, offset + count).slice();
      // A replacement of exactly the recorded length: only the recorded digest can tell it apart.
      if (offset > 0) bytes[0] = bytes[0]! ^ 0x20;
      return bytes;
    },
  };
  const step = await run(held, substituting);
  expect('refusal' in step && [step.refusal, step.facts.part, step.facts.digest]).toEqual(['object_changed', 2, false]);
  // The digest identifies only bytes held to their part's recorded digest, so a refused part is never hashed.
  expect(held.reads.length).toBe(2);
});

it('refuses a relevant row it cannot read rather than losing the object', async () => {
  // A valid export form this reader does not decode, in a field the inventory does not even use.
  const withExpression = EXPORT.replace(
    "INSERT INTO backups VALUES('b1','backups/b1.jsonl',1789590000000,56,'{}',41,'myco',0,'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc');",
    "INSERT INTO backups VALUES('b1','backups/b1.jsonl',1789590000000,56,'{' || char(13) || '}',41,'myco',0,'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc');",
  );
  const held = await staged(withExpression, 128);
  const step = await run(held);
  expect('refusal' in step && step.refusal).toBe('inventory_unreadable');
});

it('refuses a statement too large to carry in a checkpoint row, and keeps reading one that fits', async () => {
  // A relevant row this long spans parts, so the scan holding it has to travel in the checkpoint.
  const huge = `INSERT INTO blobs VALUES('proj_1','${'d'.repeat(64)}',9,'${'d'.repeat(CHECKPOINT_STATEMENT_CHARS * 2)}');`;
  const held = await staged(`${EXPORT}${huge}\n`, 64 * 1024);
  const step = await run(held);
  expect('refusal' in step && step.refusal).toBe('inventory_oversize');

  // Just inside the bound the same row is read, so the refusal is the row limit and not the row's relevance.
  const fitting = `INSERT INTO blobs VALUES('proj_1','${'e'.repeat(64)}',9,'${'e'.repeat(CHECKPOINT_STATEMENT_CHARS - 1_000)}');`;
  const inside = await staged(`${EXPORT}${fitting}\n`, 64 * 1024);
  const done = await run(inside);
  expect(done.done).toBe(true);
  if (!done.done) return;
  expect(Object.keys(done.progress.objects)).toContain(`proj_1/${'e'.repeat(64)}`);
});

it('resumes at the part it reached, reading each part once for the whole pass', async () => {
  const held = await staged(EXPORT, 48);
  let progress: InventoryProgress = newInventoryProgress();
  let steps = 0;
  for (;;) {
    const step = await continueInventory(
      { prefix: 'staging/1', parts: held.parts, sqlBytes: held.bytes.byteLength, startedAt: 0, columns: COLUMNS, progress },
      held.ports, { ...INVENTORY_LIMITS, maxPartsPerStep: 2 },
    );
    steps += 1;
    if ('refusal' in step) throw new Error(`the pass refused: ${step.refusal}`);
    progress = step.progress;
    if (step.done) break;
  }
  expect(steps).toBeGreaterThan(1);
  // One read serves both readers, so the identity costs no second read of the export.
  expect(held.reads).toEqual(held.parts.map((_part, index) => offsetOf(held.parts, index)));
});

it('refuses recorded parts that do not add up to the staged export, and a short read', async () => {
  const held = await staged(EXPORT, 96);
  const wrong = await continueInventory(
    { prefix: 'staging/1', parts: held.parts.slice(0, -1), sqlBytes: held.bytes.byteLength, startedAt: 0, columns: COLUMNS, progress: newInventoryProgress() },
    held.ports, INVENTORY_LIMITS,
  );
  expect('refusal' in wrong && wrong.refusal).toBe('inventory_disagrees');

  const short = await run(held, { async readPart() { return new Uint8Array(3); } });
  expect('refusal' in short && short.refusal).toBe('object_changed');
});

it('reads a relevant row it cannot read even behind a comment, through the canonical reader alone', async () => {
  const unreadable = "INSERT INTO backups VALUES('b1','backups/b1.jsonl',1789590000000,56,'{' || char(13) || '}',41,'myco',0,NULL);";
  for (const prefix of ['', '-- an export comment\n', '/* a block comment */\n', '\n\t']) {
    const held = await staged(`${prefix}${unreadable}\n`, 64);
    const step = await run(held);
    expect({ prefix, refusal: 'refusal' in step ? step.refusal : step.done }).toEqual({ prefix, refusal: 'inventory_unreadable' });
  }
});

it('carries the digest across continuations, and refuses a checkpoint whose digest and cursor disagree', async () => {
  const held = await staged(EXPORT, 48);
  let progress: InventoryProgress = newInventoryProgress();
  const hashed: number[] = [];
  for (;;) {
    const step = await continueInventory(
      { prefix: 'staging/1', parts: held.parts, sqlBytes: held.bytes.byteLength, startedAt: 0, columns: COLUMNS, progress },
      held.ports, { ...INVENTORY_LIMITS, maxPartsPerStep: 1 },
    );
    if ('refusal' in step) throw new Error(`the pass refused: ${step.refusal}`);
    progress = step.progress;
    hashed.push(progress.digest.bytesHashed);
    if (step.done) {
      // The identity is the plain digest of the staged bytes, accumulated one part at a time.
      expect(step.database).toEqual({ sha256: held.sha256, bytes: held.bytes.byteLength });
      break;
    }
  }
  // Each continuation's saved digest accounts for exactly the bytes its cursor has passed.
  expect(hashed).toEqual(held.parts.map((_part, index) => offsetOf(held.parts, index + 1)));

  // A digest resumed from the durable form of its checkpoint reaches the same identity as one that never stopped.
  let stored: InventoryProgress = newInventoryProgress();
  for (;;) {
    const step = await continueInventory(
      { prefix: 'staging/1', parts: held.parts, sqlBytes: held.bytes.byteLength, startedAt: 0, columns: COLUMNS, progress: stored },
      held.ports, { ...INVENTORY_LIMITS, maxPartsPerStep: 1 },
    );
    if ('refusal' in step) throw new Error(`the pass refused: ${step.refusal}`);
    stored = JSON.parse(JSON.stringify(step.progress)) as InventoryProgress;
    if (step.done) {
      expect(step.database.sha256).toBe(held.sha256);
      break;
    }
  }

  // A digest state that does not account for the cursor's bytes is a checkpoint nothing may trust.
  const tampered = { ...progress, parts: 1, digest: { ...progress.digest, bytesHashed: 0 } };
  const step = await continueInventory(
    { prefix: 'staging/1', parts: held.parts, sqlBytes: held.bytes.byteLength, startedAt: 0, columns: COLUMNS, progress: tampered },
    held.ports, INVENTORY_LIMITS,
  );
  expect('refusal' in step && step.refusal).toBe('inventory_disagrees');
});
