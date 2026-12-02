import { SESSION_PACK_FORMAT } from '../constants.js';
import { invalidPackRow, SESSION_PACK_PART_BYTES } from './session-pack-codec.js';
import { batchGuardRefused, commit, refused } from '../db/index.js';
import { deferPack, markOldPack, markPackDefect, markPackStale, retirePackPage } from '../db/sessions/session-pack-retirement.js';
import {
  claimSessionPack, SESSION_PACK_WORK_PAGE, packCursorMoved, packCutoff, packEligible, packMaterialReady, sessionPacks,
  recordPackEligibility, sessionPackMoved, sessionPackTokenMissing, type SessionPack,
} from '../db/sessions/session-packs.js';
import { duePackRechecks, postponePackRecheck, recordUnattributedPack } from '../db/sessions/session-pack-rechecks.js';
import { transcriptRetentionFact } from '../ingest/retention.js';
import { emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import { measuredContentEnv, remainingContentBudget } from './content-budget.js';
import { producePackStep, verifyPackStep } from './session-pack-work.js';

export const SESSION_PACK_CONTINUE_MS = 60_000;
const BLOB_CALLS = 24;
const BLOB_RESERVE = 4;
const STATEMENT_RESERVE = 24;

type Pass = Parameters<typeof producePackStep>[0] & {
  admitWork(): boolean;
  produced: number;
  verified: number;
  retired: number;
  examined: number;
};

function passedBy(project: string, session: string, code: string) {
  emit({ kind: 'session_pack_passed_by', project, session, error_code: code });
}

async function advancePack(pass: Pass, initial: SessionPack, cutoff: number | null) {
  const { env: { db }, now } = pass;
  const [facts] = await sessionPacks.eligibility(db, [initial], cutoff, now);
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
      const recorded = await recordPackEligibility(db, pack, now);
      if (recorded === null || recorded.stale === 1) return true;
      if (recorded.ineligible_since !== null) return false;
      pack = recorded;
    }
    if (facts.token_id === null) {
      if (await markPackDefect(db, pack, sessionPackTokenMissing, now) !== null)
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
      if (pack.state !== 'producing' || !invalidPackRow(error)) throw error;
      if (await markPackDefect(db, pack, error.message, now) !== null) passedBy(pack.project_id, pack.session_id, error.message);
      return true;
    }
  }
  return true;
}

async function recordMissingToken(db: ServerEnv['db'], key: { project_id: string; session_id: string }, now: number) {
  await commit(db, ...recordUnattributedPack(key.project_id, key.session_id, sessionPackTokenMissing, now));
  passedBy(key.project_id, key.session_id, sessionPackTokenMissing);
}

async function recheck(pass: Pass, cutoff: number) {
  const { env: { db }, now } = pass;
  const { page, more } = await duePackRechecks(db, now);
  if (page.length === 0) return { claimed: false, more: false };
  const facts = await sessionPacks.eligibility(db, page, cutoff, now);
  for (const item of page) {
    if (!pass.admitWork()) return { claimed: false, more: true };
    const observed = facts.find(row => row.project_id === item.project_id && row.session_id === item.session_id)!;
    pass.examined++;
    if (packEligible(observed)) {
      const result = await claimSessionPack(db, { observed, now, recheck: item });
      if (result.status === 'claimed') return { claimed: true, more: true };
      if (result.code === sessionPackTokenMissing) {
        await recordMissingToken(db, item, now);
        continue;
      }
    }
    await commit(db, postponePackRecheck(item, now));
  }
  return { claimed: false, more };
}

async function discover(pass: Pass, cutoff: number): Promise<boolean> {
  const { env: { db }, now } = pass;
  const cursor = await sessionPacks.state(db);
  if (cursor === null) throw new Error('session_pack_state_missing');
  const { page: candidates, more } = await sessionPacks.candidatesAfter(db, cursor, cutoff);
  if (candidates.length === 0) return false;

  const facts = await sessionPacks.eligibility(db, candidates, cutoff, now);
  for (const candidate of candidates) {
    if (!pass.admitWork()) return true;
    const observed = facts.find(row => row.project_id === candidate.project_id && row.session_id === candidate.session_id)!;
    pass.examined++;
    if (!packEligible(observed)) continue;
    const claim = await claimSessionPack(db, { observed, now, cursor, through: candidate });
    if (claim.status === 'refused' && claim.code === sessionPackTokenMissing) {
      await recordMissingToken(db, candidate, now);
      continue;
    }
    return true;
  }
  await sessionPacks.finishReceiptPage(db, cursor, candidates.at(-1)!, now);
  return more;
}

async function runPass(pass: Pass) {
  const { env: { db }, now } = pass;
  const work = await sessionPacks.workPage(db);
  const fact = await transcriptRetentionFact(db);
  const cutoff = fact.state === 'days' ? packCutoff(now, fact.days) : null;
  let more = false;
  for (const pack of work.filter(pack => pack.stale === 1)) {
    if (!pass.admitWork()) return true;
    const result = await retirePackPage(db, pack, now).catch((error: unknown) => {
      if (refused(error, sessionPackMoved)) return null;
      throw error;
    });
    if (result === null) {
      more = true;
      continue;
    }
    pass.retired++;
    emit({ kind: 'session_pack_retired', stale_reason: result.stale_reason, parts: result.parts });
  }
  for (const pack of work.filter(pack => pack.stale === 0 && pack.format_version === SESSION_PACK_FORMAT)) {
    if (!pass.admitWork()) return true;
    more = await advancePack(pass, pack, cutoff) || more;
  }
  for (const pack of work.filter(pack => pack.stale === 0 && pack.format_version < SESSION_PACK_FORMAT)) {
    if (!pass.admitWork()) return true;
    if (await markOldPack(db, pack.project_id, pack.pack_id, now) !== null) more = true;
  }
  if (!pass.admitted()) return true;
  for (const pack of await sessionPacks.oldVerified(db)) {
    if (!pass.admitWork()) return true;
    if (await markOldPack(db, pack.project_id, pack.pack_id, now) !== null) more = true;
  }
  if (cutoff === null) return more || work.length === SESSION_PACK_WORK_PAGE;
  const rechecked = await recheck(pass, cutoff);
  if (rechecked.claimed || !pass.admitted()) return true;
  return await discover(pass, cutoff) || rechecked.more || more || work.length === SESSION_PACK_WORK_PAGE;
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

/** Verifies copies of live turn statistics within the remaining wake allowance. */
export async function sessionPacking(env: ServerEnv, now: number, partBytes = SESSION_PACK_PART_BYTES) {
  const started = Date.now();
  const budget = remainingContentBudget(env.db);
  const measured = measuredContentEnv(env, { ...budget, blobCalls: Math.min(BLOB_CALLS, budget.blobCalls) });
  let examinedWork = false;
  let yielded = false;
  const admitted = () => {
    const left = remainingContentBudget(measured.env.db);
    const allowed = left.statements >= STATEMENT_RESERVE && left.blobCalls >= BLOB_RESERVE && left.wallMs > 0;
    if (!allowed && !examinedWork) yielded = true;
    return allowed;
  };
  const admitWork = () => {
    if (!admitted()) return false;
    examinedWork = true;
    return true;
  };
  const pass: Pass = { env: measured.env, now, admitted, admitWork, partBytes, produced: 0, verified: 0, retired: 0, examined: 0 };
  if (!admitted()) return { changed: 0, more: true, continueAfterMs: SESSION_PACK_CONTINUE_MS, yielded: true as const };
  const more = await runPass(pass).catch((error: unknown) => {
    if (refused(error, sessionPackMoved) || refused(error, packCursorMoved) || refused(error, batchGuardRefused)) return true;
    throw error;
  });
  const { produced, verified, retired, examined } = pass;
  if (produced + verified + retired + examined > 0) {
    const observed = await gauges(measured.env.db);
    emit({ kind: 'session_pack_pass', produced, verified, retired, examined, more,
      ...observed, ...measured.usage, elapsed_ms: Date.now() - started });
  }
  return { changed: produced + verified + retired, more, ...(more ? { continueAfterMs: SESSION_PACK_CONTINUE_MS } : {}),
    ...(yielded ? { yielded: true as const } : {}) };
}
