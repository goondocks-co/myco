/** Erasing a spore, as the dashboard's route and `myco_spores` `erase` both ask for it and are answered. */
import { SPORE_ERASE_KEPT_WORDS } from '@goondocks/myco-shared/spore-erase-words';
import type { SporeEraseAnswer } from '@goondocks/myco-shared/spore-erase-contract';
import type { Refusal } from '@goondocks/myco-shared/contract';
import { sporeEraseKept, type SporeEraseKept, type SporeEraseRefusal } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore, ServerEnv } from './adapters.js';
import { memberWriteStore, MemberWriteRefused } from '../auth/member-write-store.js';
import { listSupersedingSporeIds } from '../db/spores/edges.js';
import { eraseSpore, type EraseOutcome } from '../db/spores/erase.js';
import { getSpore } from '../db/spores/records.js';
import { sessions_projectHoldsSession as projectHoldsSession } from '../read/catalog/sessions.js';

interface SporeEraseRequest { env: ServerEnv; projectId: string; memberId: string | null; now: number; id: string; revision: number }

const eraseRefused = (code: SporeEraseRefusal, message: string): Refusal<SporeEraseRefusal> => ({ kind: 'refused', code, message });

/** The spore and the revision its caller read, or the refusal: an erase cannot be undone, so it lands only on the spore that was read. */
export function sporeEraseTarget(id: unknown, revision: unknown): { id: string; revision: number } | Refusal<SporeEraseRefusal> {
  if (typeof id !== 'string' || id === '') return eraseRefused('id_required', 'Name the spore to erase. Nothing was erased.');
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0)
    return eraseRefused('revision_required', 'Read the spore first and send the revision it answered, so that exactly what was read is erased. Nothing was erased.');
  return { id, revision };
}

/** The records that can still hold the text: those the server can name, then the ones it cannot list by spore. */
async function notErased({ env, projectId, id }: SporeEraseRequest): Promise<SporeEraseAnswer['not_erased']> {
  const scope = { projectId };
  const [successors, spore] = await Promise.all([listSupersedingSporeIds(env.db, scope, id), getSpore(env.db, scope, id)]);
  const session = spore?.sessionId ?? null;
  const held: Record<SporeEraseKept, string[] | null> = {
    merged_spores: successors.length === 0 ? null : successors,
    source_session: session !== null && await projectHoldsSession(env.db, scope, session) ? [session] : null,
    run_records: [],
    backups: [],
  };
  return sporeEraseKept.values.flatMap(what => {
    const ids = held[what];
    return ids === null ? [] : [{ what, ids, next: SPORE_ERASE_KEPT_WORDS[what] }];
  });
}

/** The erase write, made under the administrator's authority as the store holds it when the write lands. */
export async function eraseSporeWords(db: RelationalStore, request: { projectId: string; memberId: string; id: string; revision: number; now: number }): Promise<EraseOutcome | 'not_admin'> {
  const { projectId, memberId, id, revision, now } = request;
  try {
    return await eraseSpore(memberWriteStore(db, memberId, 'admin'), { projectId }, { id, revision, actor: memberId, now });
  } catch (error) {
    if (error instanceof MemberWriteRefused) return 'not_admin';
    throw error;
  }
}

/** Erase one spore for an administrator; a second erase answers the first and changes nothing. */
export async function answerSporeErase(request: SporeEraseRequest): Promise<SporeEraseAnswer | Refusal<SporeEraseRefusal>> {
  const { env, projectId, memberId, now, id } = request;
  if (memberId === null) return eraseRefused('not_admin', 'Only the owner or an administrator can erase a spore. Nothing was erased.');
  const outcome = await eraseSporeWords(env.db, { projectId, memberId, id, revision: request.revision, now });
  if (outcome === 'not_admin') return eraseRefused('not_admin', 'Only the owner or an administrator can erase a spore. Nothing was erased.');
  if (outcome === null) return eraseRefused('spore_not_found', 'This Project holds no spore with that id. Nothing was erased.');
  if ('stale' in outcome) return eraseRefused('spore_changed',
    `This spore changed after it was read: it is ${outcome.stale.status} at revision ${outcome.stale.revision}. Nothing was erased. Read it again, then erase it at that revision.`);
  const { status, revision, erasedAt, erasedBy } = outcome.erased;
  return { spore: id, status, revision, erased_at: erasedAt, erased_by: erasedBy, already: outcome.already, not_erased: await notErased(request) };
}
