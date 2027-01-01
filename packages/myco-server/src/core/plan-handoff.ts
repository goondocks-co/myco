/** A session receives a handoff: it is answered the plan, and Myco keeps who gave it the work. */
import { keepHandedWork } from '../db/lineage/evidence.js';
import { sessionWrotePlan } from '../db/plans/writers.js';
import { plans_getPlan as getPlan, type plans_ProjectPlanRow as ProjectPlanRow } from '../read/catalog/plans.js';
import { processedBody } from '../read/processed.js';
import type { ProjectKey } from '../read/scope.js';
import type { ContentStore } from './adapters.js';
import { HANDOFF_SOURCE, handoffOf } from './lineage/handoff.js';

export interface ReceivedPlan {
  row: ProjectPlanRow;
  content: string | null;
  /** Why a plan that hands work over links nobody: the receiving session prepared it itself, or the one it names never saved it. */
  notLinked: 'own' | 'unproven' | null;
  /** The session that did, where the one its handoff names wrote the plan itself. A plan's text alone proves nothing of another session. */
  from: string | null;
}

/** Null where the Project has no such plan. */
export async function receivePlan(store: ContentStore, key: ProjectKey, { planKey, sessionId, now }: { planKey: string; sessionId: string; now: number }): Promise<ReceivedPlan | null> {
  const row = await getPlan(store.db, key, planKey);
  if (row === null) return null;
  const content = await processedBody(store, key, 'plan', row.planKey), handoff = content === null ? null : handoffOf(content);
  const named = handoff?.session ?? null, own = named === sessionId;
  const from = named !== null && !own && await sessionWrotePlan(store.db, { project: key.projectId, plan: row.planKey, session: named }) ? named : null;
  if (from !== null) await keepHandedWork(store.db, { projectId: key.projectId, sessionId, source: HANDOFF_SOURCE, exchange: row.planKey, from, at: now });
  return { row, content, notLinked: handoff === null || from !== null ? null : own ? 'own' : 'unproven', from };
}
