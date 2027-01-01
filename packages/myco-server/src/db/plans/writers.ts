import type { RelationalStore } from '../../core/adapters.js';
import { first, read } from '../index.js';

/** A plan's row names the session that made it and the event that wrote it last; each session's document names the plans it wrote. */
const wrote = read<[project: string, plan: string, session: string], { wrote: number }>({ name: 'plans.sessionWrote', sql:
  `SELECT EXISTS (SELECT 1 FROM plans p WHERE p.project_id=?1 AND p.plan_key=?2 AND (p.session_id=?3
      OR EXISTS (SELECT 1 FROM events e WHERE e.project_id=p.project_id AND e.event_id=p.event_id AND e.session_id=?3)
      OR EXISTS (SELECT 1 FROM session_documents d CROSS JOIN document_plan_keys k ON k.project_id=d.project_id AND k.session_id=d.session_id
        AND k.generation=d.generation AND k.plan_key=p.plan_key WHERE d.project_id=p.project_id AND d.session_id=?3))) AS wrote` });

/** Whether a session's own machine saved this plan under it, at any time. */
export const sessionWrotePlan = async (db: RelationalStore, { project, plan, session }: { project: string; plan: string; session: string }): Promise<boolean> =>
  (await first(db, wrote.bind(project, plan, session)))?.wrote === 1;
