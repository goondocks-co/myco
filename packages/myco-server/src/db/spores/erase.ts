import { USER_AGENT_ID } from '../../constants.js';
import type { RelationalStore } from '../../core/adapters.js';
import type { ProjectKey } from '../../read/scope.js';
import { assertion, commitNamed, refusalCode, refusalDetail, write } from '../index.js';

/**
 * Erasing a spore clears its own words: its text fields, its copy in each curation snapshot, what the curation answer that wrote or retired it says of it,
 * and the reasons of its own history events. Its search document leaves by the trigger on its row, and its vector, which no
 * longer answers for it, is deleted by a later embedding pass. Every other record keeps its text, and may
 * quote the spore: the explanation of a curation decision it took part in, other spores and the reasons in their history, sessions and run records.
 *
 * An assertion at the head of the batch admits the erase only for a spore the Project holds, not yet erased, at the revision the caller read. A spore that
 * was current becomes obsolete and leaves the set that searches, prompts and curation choose from; any other status is kept, and a read by id still
 * answers. The erase raises the revision and is the spore's last change.
 */
export interface ErasedSpore { status: string; revision: number; erasedAt: number; erasedBy: string | null }
export type EraseOutcome = { erased: ErasedSpore; already: boolean } | { stale: { status: string; revision: number } } | null;

const ERASE_REFUSED = refusalCode('spore_erase_refused');

const admitted = assertion<[project: string, id: string, revision: number]>({
  name: 'sporeErase.admitted', refusal: ERASE_REFUSED,
  when: 'EXISTS (SELECT 1 FROM spores WHERE project_id=?1 AND id=?2 AND erased_at IS NULL AND revision=?3)',
  detail: `COALESCE((SELECT json_object('status',status,'revision',revision,'erasedAt',erased_at,'erasedBy',erased_by) FROM spores WHERE project_id=?1 AND id=?2),'')`,
});

/** The words a curation's snapshots hold of the spore; a snapshot without them can no longer bring it back. */
const SNAPSHOT_WORDS = ['content', 'agentLine', 'context', 'tags', 'filePath', 'properties', 'contentHash'].map(key => `'$.${key}'`).join(',');
const clearSnapshots = write<[project: string, id: string]>({
  name: 'sporeErase.snapshots',
  sql: `UPDATE spore_curation_unit_members SET before_json=json_remove(before_json,${SNAPSHOT_WORDS}),after_json=json_remove(after_json,${SNAPSHOT_WORDS})
    WHERE project_id=?1 AND spore_id=?2`,
});

const answersNaming = (role: string) => `project_id=?1 AND answer IS NOT NULL AND run_id IN (
  SELECT u.source_run_id FROM spore_curation_unit_members m CROSS JOIN spore_curation_units u ON u.project_id=m.project_id AND u.id=m.unit_id
  WHERE m.project_id=?1 AND m.spore_id=?2 AND m.role='${role}' AND u.source_run_id IS NOT NULL)`;

/** The accepted curation answer that wrote the spore holds its words twice: as the run gave them and as they were stored. */
const clearWrittenAnswer = write<[project: string, id: string]>({
  name: 'sporeErase.writtenAnswer',
  sql: `UPDATE spore_curation_answers SET answer=(SELECT json_replace(spore_curation_answers.answer,
      '$.notes['||n.key||'].content','','$.notes['||n.key||'].agentLine',NULL,'$.notes['||n.key||'].context',NULL,'$.notes['||n.key||'].tags',NULL,
      '$.notes['||n.key||'].filePath',NULL,'$.notes['||n.key||'].properties',NULL,'$.notes['||n.key||'].contentHash',NULL,
      '$.answer.notes['||n.key||'].content','','$.answer.notes['||n.key||'].agent_line','')
    FROM json_each(spore_curation_answers.answer,'$.notes') n WHERE json_extract(n.value,'$.id')=?2)
    WHERE ${answersNaming('output')} AND EXISTS (SELECT 1 FROM json_each(spore_curation_answers.answer,'$.notes') n WHERE json_extract(n.value,'$.id')=?2)`,
});
const clearRetiredAnswer = write<[project: string, id: string]>({
  name: 'sporeErase.retiredAnswer',
  sql: `UPDATE spore_curation_answers SET answer=(SELECT json_replace(spore_curation_answers.answer,'$.answer.retire['||r.key||'].reason','')
    FROM json_each(spore_curation_answers.answer,'$.answer.retire') r WHERE json_extract(r.value,'$.id')=?2)
    WHERE ${answersNaming('retired')} AND EXISTS (SELECT 1 FROM json_each(spore_curation_answers.answer,'$.answer.retire') r WHERE json_extract(r.value,'$.id')=?2)`,
});

/** Why the spore moved can quote it, so each of its own events keeps what happened, who did it, when and the successor, and loses the reason. */
const clearReasons = write<[project: string, id: string]>({
  name: 'sporeErase.reasons', sql: 'UPDATE resolution_events SET reason=NULL WHERE project_id=?1 AND spore_id=?2 AND reason IS NOT NULL',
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
export async function eraseSpore(db: RelationalStore, scope: ProjectKey, request: { id: string; actor: string; now: number; revision: number }): Promise<EraseOutcome> {
  const { id, actor, now, revision } = request;
  const project = scope.projectId;
  try {
    const { spore } = await commitNamed(db, {
      admitted: admitted.bind(project, id, revision),
      writtenAnswer: clearWrittenAnswer.bind(project, id),
      retiredAnswer: clearRetiredAnswer.bind(project, id),
      snapshots: clearSnapshots.bind(project, id),
      reasons: clearReasons.bind(project, id),
      event: insertEvent.bind(project, crypto.randomUUID(), id, actor, now),
      spore: clearSpore.bind(project, id, actor, now),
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
