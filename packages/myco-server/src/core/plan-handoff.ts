/** A session receives a handoff: it is answered the plan, and Myco keeps who gave it the work. */
import { keepHandedWork } from '../db/lineage/evidence.js';
import { plans_getPlan as getPlan, type plans_ProjectPlanRow as ProjectPlanRow } from '../read/catalog/plans.js';
import { processedBody } from '../read/processed.js';
import type { ProjectKey } from '../read/scope.js';
import type { ContentStore } from './adapters.js';
import { HANDOFF_SOURCE, handoffSource } from './lineage/handoff.js';

export interface ReceivedPlan { row: ProjectPlanRow; content: string | null; /** The session its handoff names; null for a plan that hands nothing over. */ from: string | null }

/** Null where the Project has no such plan. */
export async function receivePlan(store: ContentStore, key: ProjectKey, { planKey, sessionId, now }: { planKey: string; sessionId: string; now: number }): Promise<ReceivedPlan | null> {
  const row = await getPlan(store.db, key, planKey);
  if (row === null) return null;
  const content = await processedBody(store, key, 'plan', row.planKey), from = content === null ? null : handoffSource(content);
  if (from !== null) await keepHandedWork(store.db, { projectId: key.projectId, sessionId, source: HANDOFF_SOURCE, exchange: row.planKey, from, at: now });
  return { row, content, from };
}
