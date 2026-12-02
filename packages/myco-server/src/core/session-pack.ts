import { SESSION_PACK_FORMAT } from '../constants.js';
import { SESSION_PACK_PART_BYTES } from './session-pack-codec.js';
import { batchGuardRefused, refused, type Bound } from '../db/index.js';
import { deferPack, markOldPack, markPackStale, retirePackPage } from '../db/sessions/session-pack-retirement.js';
import {
  claimSessionPack, SESSION_PACK_WORK_PAGE, packCursorMoved, packCutoff, packEligible, packMaterialReady, sessionPacks,
  recordPackEligibility, sessionPackMoved, sessionPackTokenMissing, type PackCandidate, type SessionPack,
} from '../db/sessions/session-packs.js';
import { observeTranscriptRetention } from '../ingest/retention.js';
import { emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import { measuredContentEnv, remainingContentBudget } from './content-budget.js';
import { producePackStep, verifyPackStep } from './session-pack-work.js';

export const SESSION_PACK_CONTINUE_MS = 60_000;
const REST_MS = 6 * 60 * 60_000;
const BLOB_CALLS = 24;
const BLOB_RESERVE = 4;
const STATEMENT_RESERVE = 24;
const rowDefects = new Set(['session_pack_unsafe_integer', 'session_pack_invalid_row']);

type Pass = Parameters<typeof producePackStep>[0] & {
  produced: number;
  verified: number;
  retired: number;
  examined: number;
};

function passedBy(project: string, session: string, code: string) {
  emit({ kind: 'session_pack_passed_by', project, session, error_code: code });
}

async function advancePack(pass: Pass, initial: SessionPack, cutoff: number | null, policy: Bound) {
  const { env: { db }, now } = pass;
  const [facts] = await sessionPacks.eligibility(db, [initial], cutoff);
  if (facts === undefined || facts.e9 === 0) return false;
  if (facts.generation !== initial.generation) {
    const changed = await markPackStale(db, initial, 'mismatch', now);
    if (changed !== null) emit({ kind: 'session_pack_mismatch', project: initial.project_id, session: initial.session_id, part: null,
      expected_generation: initial.generation, live_generation: facts.generation });
    return true;
  }

  let pack = initial;
  const ready = packMaterialReady(facts);
  if (pack.state === 'producing') {
    const eligible = ready && facts.e1 === 1;
    if (!eligible || pack.ineligible_since !== null) {
      const recorded = await recordPackEligibility(db, pack, { now, cutoff, policy });
      if (recorded === null || recorded.stale === 1) return true;
      if (recorded.ineligible_since !== null) return false;
      pack = recorded;
    }
    if (facts.token_id === null) {
      if (await markPackStale(db, pack, 'abandoned', now) !== null)
        passedBy(pack.project_id, pack.session_id, sessionPackTokenMissing);
      return true;
    }
  } else if (pack.state === 'restored' && !ready) {
    await deferPack(db, pack, now);
    return false;
  }

  while (pass.admitted()) {
    try {
      const step = pack.state === 'producing' ? await producePackStep(pass, pack, facts.token_id!) : await verifyPackStep(pass, pack);
      if (step.kind === 'paused') break;
      if (step.kind === 'mismatch') {
        const changed = await markPackStale(db, pack, 'mismatch', now);
        const { part, expectedDigest, storedDigest, liveDigest } = step.mismatch;
        if (changed !== null) emit({ kind: 'session_pack_mismatch', project: pack.project_id, session: pack.session_id, part,
          expected_digest: expectedDigest, stored_digest: storedDigest, live_digest: liveDigest });
        return true;
      }
      if (step.kind === 'verified') {
        pass.verified++;
        return false;
      }
      if (step.kind === 'produced') pass.produced++;
      pack = step.pack;
    } catch (error) {
      if (pack.state !== 'producing' || !(error instanceof Error) || !rowDefects.has(error.message)) throw error;
      if (await markPackStale(db, pack, 'abandoned', now) !== null) passedBy(pack.project_id, pack.session_id, error.message);
      return true;
    }
  }
  return true;
}

const positionOf = (key: PackCandidate) => ({
  cursor_received: key.last_received_at, cursor_project: key.project_id, cursor_session: key.session_id, rest_until: 0,
});

async function discover(pass: Pass, cutoff: number | null): Promise<boolean> {
  const { env: { db }, now } = pass;
  // A format upgrade visits newer receipts even while new claims are held.
  const horizon = SESSION_PACK_FORMAT > 1 ? now : cutoff;
  if (horizon === null) return false;
  const cursor = await sessionPacks.state(db);
  if (cursor === null) throw new Error('session_pack_state_missing');
  if (cursor.rest_until > now) return false;

  const candidates = await sessionPacks.candidatesAfter(db, cursor, horizon);
  if (candidates.length === 0) {
    await sessionPacks.cursorAdvance(db, cursor.revision,
      { cursor_received: -1, cursor_project: '', cursor_session: '', rest_until: now + REST_MS });
    return false;
  }

  const facts = await sessionPacks.eligibility(db, candidates, cutoff);
  for (const candidate of candidates) {
    const observed = facts.find(row => row.project_id === candidate.project_id && row.session_id === candidate.session_id);
    if (observed === undefined) throw new Error('session_pack_eligibility_missing');
    if (!pass.admitted()) return true;
    pass.examined++;
    if (observed.old_pack_id !== null) await markOldPack(db, observed.project_id, observed.old_pack_id, now);
    if (!packEligible(observed)) continue;
    if (observed.token_id === null) {
      passedBy(observed.project_id, observed.session_id, sessionPackTokenMissing);
      continue;
    }
    // The page may contain eligible sessions after this claim's key.
    const claim = await claimSessionPack(db, { observed, now, cursor, through: candidate });
    if (claim.status === 'refused' && claim.code === sessionPackTokenMissing) {
      passedBy(observed.project_id, observed.session_id, claim.code);
      continue;
    }
    return true;
  }
  await sessionPacks.cursorAdvance(db, cursor.revision, positionOf(candidates.at(-1)!));
  return true;
}

async function runPass(pass: Pass) {
  const { env: { db }, now } = pass;
  const work = await sessionPacks.workPage(db);
  const { fact, guard } = await observeTranscriptRetention(db);
  const cutoff = fact.state === 'days' ? packCutoff(now, fact.days) : null;
  let more = false;
  for (const pack of work.filter(pack => pack.stale === 1)) {
    if (!pass.admitted()) return true;
    const result = await retirePackPage(db, pack, now).catch((error: unknown) => {
      if (refused(error, sessionPackMoved)) return null;
      throw error;
    });
    if (result === null) {
      more = true;
      continue;
    }
    pass.retired++;
    emit({ kind: 'session_pack_retired', reason: result.stale_reason, parts: result.parts });
  }
  for (const pack of work.filter(pack => pack.stale === 0 && pack.format_version === SESSION_PACK_FORMAT)) {
    if (!pass.admitted()) return true;
    more = await advancePack(pass, pack, cutoff, guard.assertion) || more;
  }
  for (const pack of work.filter(pack => pack.stale === 0 && pack.format_version < SESSION_PACK_FORMAT)) {
    if (!pass.admitted()) return true;
    if (await markOldPack(db, pack.project_id, pack.pack_id, now) !== null) more = true;
  }
  return !pass.admitted() || await discover(pass, cutoff) || more || work.length === SESSION_PACK_WORK_PAGE;
}

async function gauges(db: ServerEnv['db']) {
  const values = new Map((await sessionPacks.totals(db)).map(row => [`${row.kind}:${row.state}`, row.count]));
  const value = (key: string) => values.get(key) ?? 0;
  const packed = value('temperature:packed');
  return {
    sessions_hot: Math.max(0, value('temperature:all') - packed - value('temperature:cooling')
      - value('temperature:cold') - value('temperature:warming')),
    sessions_packed: packed,
    packs_producing: value('pack:producing'),
    packs_produced: value('pack:produced'),
    packs_verified: value('pack:verified'),
    packs_restored: value('pack:restored'),
    packs_stale: value('pack:stale'),
  };
}

/** Uses the wake allowance left by archive work to verify copies of live turn statistics. */
export async function sessionPacking(env: ServerEnv, now: number, partBytes = SESSION_PACK_PART_BYTES) {
  const started = Date.now();
  const budget = remainingContentBudget(env.db);
  const measured = measuredContentEnv(env, { ...budget, blobCalls: Math.min(BLOB_CALLS, budget.blobCalls) });
  const admitted = () => {
    const left = remainingContentBudget(measured.env.db);
    return left.statements >= STATEMENT_RESERVE && left.blobCalls >= BLOB_RESERVE && left.wallMs > 0;
  };
  const pass: Pass = { env: measured.env, now, admitted, partBytes, produced: 0, verified: 0, retired: 0, examined: 0 };
  if (!admitted()) return { changed: 0, more: true, continueAfterMs: SESSION_PACK_CONTINUE_MS };
  const more = await runPass(pass).catch((error: unknown) => {
    if (refused(error, sessionPackMoved) || refused(error, packCursorMoved) || refused(error, batchGuardRefused)) return true;
    throw error;
  });
  const observed = await gauges(measured.env.db);
  const { produced, verified, retired, examined } = pass;
  emit({ kind: 'session_pack_pass', produced, verified, retired, examined, more,
    ...observed, ...measured.usage, elapsed_ms: Date.now() - started });
  return { changed: produced + verified + retired, more, ...(more ? { continueAfterMs: SESSION_PACK_CONTINUE_MS } : {}) };
}
