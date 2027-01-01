/** Who stands to a session, for any list or page that names one: what its own Project answers, and what the viewer's others do where that did not. */
import type { Elsewhere } from '../core/lineage/relations.js';
import type { RelationalStore } from '../core/adapters.js';
import { leadsElsewhere, rowKey, type AskedElsewhere } from '../db/lineage/elsewhere.js';
import type { AdmittedProjects, ProjectKey } from './scope.js';

/** The relations a row's start recorded and its own Project did not answer. */
function unanswered(row: Record<string, unknown>, projectId: string): AskedElsewhere[] {
  return (['started_by', 'continues'] as const).filter((kind) => Number(row[`${kind}_recorded`]) === 1 && row[`${kind}_session`] === null)
    .map((kind) => ({ projectId, sessionId: row.session_id as string, kind }));
}

/** The relation of a reader who is told of one Project only. */
export const ownProject = ({ projectId }: ProjectKey): AdmittedProjects => ({ kind: 'named', projectIds: [projectId] });

/** Reads, once for all of `rows`, what the viewer's other Projects answer; the answer for a row is empty where there is nothing to tell. */
export async function elsewhereFor<T>(db: RelationalStore, viewer: AdmittedProjects, rows: readonly T[], projectOf: (row: T) => string): Promise<(row: T) => Elsewhere> {
  const found = await leadsElsewhere(db, viewer, rows.flatMap((row) => unanswered(row as Record<string, unknown>, projectOf(row))));
  return (row) => found.get(rowKey(projectOf(row), (row as { session_id: string }).session_id)) ?? {};
}
