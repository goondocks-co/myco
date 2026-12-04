import type { RelationalStore } from './adapters.js';
import type { RestoreOutcome } from './backup.js';
import type { snapshotPackReader } from './session-pack-snapshot.js';
import { restorePackTemperature, restoreSessionPack } from '../db/sessions/session-pack-restore.js';
import { commit } from '../db/index.js';

type Row = Record<string, unknown>;

/** Counts pack-owned rows on either side of their atomic publication, across restore checkpoints. */
export interface PackHolderTally {
  stage: 'before' | 'after';
  checked: number;
  partsBefore: number;
  proofsBefore: number;
  partsAfter: number;
  proofsAfter: number;
}

type HolderTable = 'session_pack_parts' | 'registered_content_proofs';

export async function nextPackHolderTally(input: {
  table: string;
  tally: PackHolderTally | null | undefined;
  byTable: ReadonlyMap<string, readonly Row[]>;
  proofs: readonly Row[];
  pageSize: number;
  heldByKey: (table: HolderTable, rows: readonly Row[]) => Promise<number>;
  outcome: RestoreOutcome;
}): Promise<PackHolderTally | null | undefined> {
  const { table, byTable, proofs, pageSize, heldByKey, outcome } = input;
  const before = table === 'session_packs' && (byTable.get(table)?.length ?? 0) > 0 && input.tally?.stage !== 'after';
  const after = table === 'session_pack_parts' && input.tally?.stage === 'after';
  if (!before && !after) return undefined;
  const tally = input.tally ?? { stage: 'before', checked: 0, partsBefore: 0, proofsBefore: 0, partsAfter: 0, proofsAfter: 0 };
  const parts = byTable.get('session_pack_parts') ?? [];
  const inParts = tally.checked < parts.length;
  const start = inParts ? tally.checked : tally.checked - parts.length;
  const page = (inParts ? parts : proofs).slice(start, start + pageSize);
  const held = page.length === 0 ? 0 : await heldByKey(inParts ? 'session_pack_parts' : 'registered_content_proofs', page);
  const slot = inParts ? (before ? 'partsBefore' : 'partsAfter') : (before ? 'proofsBefore' : 'proofsAfter');
  const checked = tally.checked + page.length;
  const next = { ...tally, checked, [slot]: tally[slot] + held };
  if (checked < parts.length + proofs.length) return next;
  if (before) return { ...next, checked: 0, stage: 'after' };
  outcome.tables.session_pack_parts = { rows: parts.length, inserted: Math.max(next.partsAfter - next.partsBefore, 0) };
  const proofOutcome = outcome.tables.registered_content_proofs;
  if (proofOutcome !== undefined) proofOutcome.inserted += Math.max(next.proofsAfter - next.proofsBefore, 0);
  return null;
}

/** Applies a page of optional pack data, recording a skip while keeping the rest of the restore moving. */
export async function restorePackPage(input: {
  db: RelationalStore;
  rows: readonly Row[];
  table: 'session_temperature' | 'session_packs';
  read: ReturnType<typeof snapshotPackReader>;
  now: number;
  outcome: RestoreOutcome['tables'][string] | undefined;
}) {
  const { db, rows, table, read, now, outcome } = input;
  const skips = new Set(outcome?.skipped?.split('. ') ?? []);
  let inserted = outcome?.inserted ?? 0;
  for (const row of rows) {
    if (table === 'session_temperature') {
      const statement = restorePackTemperature(row);
      if (statement === null) skips.add('session temperature is invalid');
      else inserted += (await commit(db, statement))[0].results.length;
      continue;
    }
    const pack = await read(row);
    if ('skipped' in pack) {
      skips.add(pack.skipped);
      continue;
    }
    const result = await restoreSessionPack(db, pack.portable, now);
    if (result.inserted === true) inserted++;
    else if (result.skipped !== undefined) skips.add(result.skipped);
  }
  return { inserted, ...(skips.size === 0 ? {} : { skipped: [...skips].join('. ') }) };
}
