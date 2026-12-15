import { USER_AGENT_ID } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import type { ReadScope } from '../../read/scope.js';
import { assertion, commitNamed, refusalCode, refusalDetail, write } from '../index.js';
import { curationRedactionWrites } from './curation-redaction.js';

/**
 * Erasing a spore clears its own words and, through curation's redaction, the free text of every decision that names it.
 *
 * An assertion at the head of the batch admits one erase of a spore the Project holds, not yet erased, at the revision its caller read; every write to the
 * spore raises that revision, so an erase that lost to one is refused and writes nothing. The spore keeps its id, type, author, source and creation date,
 * and its links to other spores. A current spore becomes obsolete, since everything served to an agent is chosen from the active set; any other status is
 * kept. The erase is the spore's last change.
 */
export interface ErasedSpore { status: string; revision: number; erasedAt: number; erasedBy: string | null }
export type EraseOutcome = { erased: ErasedSpore; already: boolean } | { stale: { status: string; revision: number } } | null;

const ERASE_REFUSED = refusalCode('spore_erase_refused');

const admitted = assertion<[project: string, id: string, revision: number]>({
  name: 'sporeErase.admitted', refusal: ERASE_REFUSED,
  when: 'EXISTS (SELECT 1 FROM spores WHERE project_id=?1 AND id=?2 AND erased_at IS NULL AND revision=?3)',
  detail: `COALESCE((SELECT json_object('status',status,'revision',revision,'erasedAt',erased_at,'erasedBy',erased_by) FROM spores WHERE project_id=?1 AND id=?2),'')`,
});
const insertEvent = write<[project: string, event: string, id: string, actor: string, at: number]>({
  name: 'sporeErase.event',
  sql: `INSERT INTO resolution_events(project_id,id,agent_id,spore_id,action,author,created_at) VALUES(?1,?2,'${USER_AGENT_ID}',?3,'erase',?4,?5)`,
});
const clearSpore = write<[project: string, id: string, actor: string, at: number], ErasedSpore>({
  name: 'sporeErase.spore',
  sql: `UPDATE spores SET content='',agent_line=NULL,context=NULL,tags=NULL,file_path=NULL,properties=NULL,content_hash=NULL,
      status=CASE status WHEN 'active' THEN 'obsolete' ELSE status END,revision=revision+1,updated_at=?4,erased_at=?4,erased_by=?3
    WHERE project_id=?1 AND id=?2 RETURNING status,revision,erased_at AS erasedAt,erased_by AS erasedBy`,
});

/** Erase one spore at the revision its caller read, or report it already erased, moved since it was read, or null when the Project does not hold it. */
export async function eraseSpore(db: RelationalStore, scope: ReadScope, request: { id: string; actor: string; now: number; revision: number }): Promise<EraseOutcome> {
  const { id, actor, now, revision } = request;
  const project = scope.projectId;
  try {
    const { spore } = await commitNamed(db, {
      admitted: admitted.bind(project, id, revision),
      event: insertEvent.bind(project, crypto.randomUUID(), id, actor, now),
      spore: clearSpore.bind(project, id, actor, now),
      curation: curationRedactionWrites(now, { project, id }),
    });
    return { erased: spore.results[0]!, already: false };
  } catch (error) {
    const detail = refusalDetail(error, ERASE_REFUSED);
    if (detail === null) throw error;
    if (detail === '') return null;
    const held = JSON.parse(detail) as { status: string; revision: number; erasedAt: number | null; erasedBy: string | null };
    return held.erasedAt === null ? { stale: { status: held.status, revision: held.revision } } : { erased: { ...held, erasedAt: held.erasedAt }, already: true };
  }
}
