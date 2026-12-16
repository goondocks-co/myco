/**
 * `myco_run_plans`: a plan curation run's one write, a decision for one assigned plan (`resolveAssignedPlan`). The
 * plan, the revision the decision binds and the evidence it may cite are the run's own assignment, read off its row.
 */
import type { RunPort } from '../../core/run-tools.js';
import type { ToolInput } from '../validate.js';

export async function handleRunPlans(input: ToolInput, plans: RunPort<'resolvePlan'>): Promise<unknown> {
  return plans.resolve({ planId: input.plan_id, decision: input.decision, note: input.note, evidence: input.evidence, supersededBy: input.superseded_by });
}
