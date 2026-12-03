import { packRetirementPage, packRetirementPending, retirePackPage } from '../db/sessions/session-pack-retirement.js';
import { emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import { remainingContentBudget } from './content-budget.js';

const PACKS_PER_PASS = 4;
const RETIREMENT_STATEMENTS = 7;

/** Retires existing session packs within the remaining wake allowance. */
export async function retireSessionPacks({ db }: ServerEnv, now: number) {
  const page = await packRetirementPage(db, PACKS_PER_PASS);
  if (page.length === 0) return { changed: 0, more: false };

  let changed = 0;
  for (const pack of page) {
    const left = remainingContentBudget(db);
    if (left.statements <= RETIREMENT_STATEMENTS || left.wallMs <= 0) break;
    const retired = await retirePackPage(db, pack, now);
    if (retired === null) continue;
    changed++;
    emit({ kind: 'session_pack_retired', stale_reason: retired.stale_reason, parts: retired.parts });
  }
  return { changed, more: await packRetirementPending(db) };
}
