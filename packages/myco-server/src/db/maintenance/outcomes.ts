/**
 * The latest outcome of each store check, one row per check. A check is the only way to name a row, so no caller can
 * reach any other key, and every decision reads a RETURNING row or an in-batch assertion. A running record carries the
 * last finished outcome as `previous` until its own run finishes, so a finding stays readable while it is checked again.
 * A failed run keeps it too, whatever it found itself: only a run that reached its end says a problem is gone.
 * A run that stopped before its end is counted with those in a row before it. One the server stopped with, so nothing
 * recorded its end, is a failed one once the next run takes its place, unless what was found before it still stands.
 */
import type { RelationalStore } from '../../core/adapters.js';
import type { MaintenanceCheck, MaintenanceOutcome, MaintenanceRecords } from '../../core/store-maintenance.js';
import { assertion, commit, read, readSet, write } from '../index.js';
import { moveAttentionForCheck } from '../meta/marks.js';
import { MAX_FINDINGS } from './findings.js';

const OUTCOME_KEY: Readonly<Record<MaintenanceCheck, string>> = { optimize: 'maintenance.optimize', integrity: 'maintenance.integrity' };

const stored = read<[key: string], { value: string }>({ name: 'maintenance.outcome', sql: 'SELECT value FROM schema_meta WHERE key=?1' });
/** Whether what a run before it found still stands: `run` did not reach its end. */
const foundBefore = (run: string): string => `(json_extract(${run},'$.state') IN ('running','failed') AND json_array_length(value,'$.previous.findings')>0)`;
/** What the record `value` and the one before it found together, each problem once. */
const FOUND_BY_BOTH = `(SELECT json_group_array(found.value) FROM (SELECT f.value FROM json_each(schema_meta.value,'$.previous.findings') f
    UNION SELECT f.value FROM json_each(schema_meta.value,'$.findings') f LIMIT ${MAX_FINDINGS}) found)`;
/** How many runs in a row had stopped before the end when the record `value` was begun. */
const STOPPED_BEFORE = `CASE WHEN json_extract(value,'$.previous.state')='failed' THEN COALESCE(json_extract(value,'$.previous.unfinished'),1) ELSE 0 END`;
/** What the record `value` leaves behind when a new run takes its place; `lastEnded` reads the same of one no run has replaced. */
const LEFT = `CASE WHEN ${foundBefore('value')} THEN json_set(json_extract(value,'$.previous'),'$.findings',json(${FOUND_BY_BOTH}))
      WHEN json_extract(value,'$.state')<>'running' THEN json_remove(value,'$.previous')
      ELSE json_set(json_remove(value,'$.previous'),'$.state','failed','$.errorClass','interrupted','$.unfinished',1+${STOPPED_BEFORE}) END`;
const claim = write<[key: string, record: string, bounded: number, claimedAt: number, notBefore: number | null], { value: string }>({
  name: 'maintenance.claimOutcome',
  sql: `INSERT OR REPLACE INTO schema_meta(key,value) SELECT ?1,json_set(?2,'$.previous',json((SELECT ${LEFT}
      FROM schema_meta WHERE key=?1))) WHERE NOT EXISTS(SELECT 1 FROM schema_meta WHERE key=?1 AND (
      (?3=1 AND json_extract(value,'$.state')='running' AND CAST(json_extract(value,'$.claimExpiresAt') AS INTEGER)>?4)
      OR (?5 IS NOT NULL AND CAST(json_extract(value,'$.startedAt') AS INTEGER)>?5)))
    RETURNING value`,
});
const held = assertion<[key: string, runId: string, at: number]>({
  name: 'maintenance.progressHeld',
  sql: `SELECT CASE WHEN EXISTS(SELECT 1 FROM schema_meta WHERE key=?1 AND json_extract(value,'$.runId')=?2
      AND json_extract(value,'$.state')='running'
      AND (json_extract(value,'$.claimExpiresAt') IS NULL OR json_extract(value,'$.claimExpiresAt')>?3))
    THEN 1 ELSE json_extract('[]','$[maintenance_claim_lost]') END`,
});
const replace = write<[record: string, key: string, runId: string], { key: string }>({
  name: 'maintenance.replaceOwnOutcome',
  sql: `UPDATE schema_meta SET value=CASE WHEN json_extract(?1,'$.state')<>'failed' THEN ?1
      WHEN ${foundBefore('?1')} THEN json_set(?1,'$.previous',json(json_extract(value,'$.previous'))) ELSE json_set(?1,'$.unfinished',1+${STOPPED_BEFORE}) END
    WHERE key=?2 AND json_extract(value,'$.runId')=?3 RETURNING key`,
});
const checkpoint = write<[record: string, key: string, runId: string], { key: string }>({
  name: 'maintenance.checkpointOwnOutcome',
  sql: `UPDATE schema_meta SET value=json_set(?1,'$.previous',json(json_extract(value,'$.previous')))
    WHERE key=?2 AND json_extract(value,'$.runId')=?3 RETURNING key`,
});

/** The stored outcome text of one check, or null when it never ran. */
export async function maintenanceOutcomeText(db: RelationalStore, check: MaintenanceCheck): Promise<string | null> {
  const [[row]] = await readSet(db, stored.bind(OUTCOME_KEY[check]));
  return row?.value ?? null;
}

interface MaintenanceClaim {
  /** Refuse while a running record's bound has not passed. */
  bounded: boolean;
  claimedAt: number;
  /** Refuse while the last run started after this instant; null skips the cadence. */
  notBefore: number | null;
}

/** Writes a new run's record unless a holder or the cadence blocks it. Answers whether this run holds the record. */
export async function claimMaintenanceOutcome(db: RelationalStore, record: MaintenanceOutcome, gate: MaintenanceClaim): Promise<boolean> {
  const key = OUTCOME_KEY[record.check];
  const [claimed] = await commit(db, claim.bind(key, JSON.stringify(record), gate.bounded ? 1 : 0, gate.claimedAt, gate.notBefore), moveAttentionForCheck.bind(key, record.runId));
  return claimed.results.length === 1;
}

/** Records a checkpoint, refused with `maintenance_claim_lost` once this run no longer holds a live claim. */
export async function recordMaintenanceProgress(db: RelationalStore, record: MaintenanceOutcome, now: number): Promise<void> {
  const key = OUTCOME_KEY[record.check];
  await commit(db, held.bind(key, record.runId, now), checkpoint.bind(JSON.stringify(record), key, record.runId));
}

/** Records a finished run, only over the record that run created. Answers whether it landed. */
export async function completeMaintenanceOutcome(db: RelationalStore, record: MaintenanceOutcome): Promise<boolean> {
  const key = OUTCOME_KEY[record.check];
  const [replaced] = await commit(db, replace.bind(JSON.stringify(record), key, record.runId), moveAttentionForCheck.bind(key, record.runId));
  return replaced.results.length === 1;
}

/** What a claimed run may write through `db`: its progress and its outcome, over the record its own claim created and nothing else. */
export const maintenanceRecords = (db: RelationalStore): MaintenanceRecords => Object.freeze({
  progress: (record: MaintenanceOutcome, now: number) => recordMaintenanceProgress(db, record, now),
  finish: (record: MaintenanceOutcome) => completeMaintenanceOutcome(db, record),
});
