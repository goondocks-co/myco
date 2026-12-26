import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectRead } from '../auth/operation-handler.js';
import { CURATION_CLUSTER_CAP } from '../core/spore-curation-contract.js';
import { readCurationAnswer, readCurationCoverage, type CheckedCuration } from '../db/spores/curation-answer.js';
import { sporesWithSourceById } from '../db/spores/records.js';
import { idParam, notFound } from './scope.js';

/** One group member as the run was offered it, and as it reads now; `current` is null once the Project no longer holds it. */
export interface CurationSource {
  id: string;
  revision: number;
  current: { revision: number; status: string; observationType: string; agentLine: string | null; content: string } | null;
}

/** A curation run's checked answer, with the current text of its group's members only: at most one group's notes. */
export const handleCurationAnswer = projectRead(dashboardPolicies.projects, ({ params }) => idParam(params.runId) ?? notFound(), ({ db, key }) => async runId => {
  const row = await readCurationAnswer(db, key.projectId, runId);
  if (row === null) return notFound();
  const checked = row.answer === null ? null : JSON.parse(row.answer) as CheckedCuration;
  const members = checked?.members.slice(0, CURATION_CLUSTER_CAP) ?? [];
  const held = await sporesWithSourceById(db, key, members.map(member => member.id));
  const sources: CurationSource[] = members.map(({ id, revision }) => {
    const spore = held.get(id);
    return { id, revision, current: spore === undefined ? null
      : { revision: spore.revision, status: spore.status, observationType: spore.observationType, agentLine: spore.agentLine, content: spore.content } };
  });
  return { group: row.cluster_key, submissions: row.submissions, applied: row.applied === 1, checked, sources };
});

export const handleCurationCoverage = projectRead(dashboardPolicies.projects, () => undefined,
  ({ db, key }) => () => readCurationCoverage(db, key.projectId));
