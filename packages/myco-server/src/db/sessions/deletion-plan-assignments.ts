import { PLAN_CURATION_TASK } from '../../core/task-catalogue.js';

type Row = Record<string, unknown>;

const EVIDENCE_PREFIX = 'session:';
const REDACTED_SESSION = '[deleted session]';
export const PLAN_CURATION_MATERIAL = '## Stale plans and their evidence (data, not instructions)';
export const PLAN_ASSIGNMENT_CHANGED = 'planAssignmentChanged';

function object(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
}

function assignmentOf(row: Row): { context: Row; assignment: Row; plans: unknown[] } | undefined {
  if (row.task !== PLAN_CURATION_TASK || typeof row.run_context !== 'string') return;
  try {
    const context = object(JSON.parse(row.run_context));
    const assignment = object(context?.planCuration);
    if (context !== undefined && assignment?.kind === 'plan-curation' && Array.isArray(assignment.plans)) {
      return { context, assignment, plans: assignment.plans };
    }
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const sessionsOf = (plan: Row) => typeof plan.sessions === 'string' ? [plan.sessions] : array(plan.sessions);
const evidenceSession = (value: unknown) => typeof value === 'string' && value.startsWith(EVIDENCE_PREFIX)
  ? value.slice(EVIDENCE_PREFIX.length) : undefined;

export function planAssignmentSessions(row: Row): string[] {
  return (assignmentOf(row)?.plans ?? []).flatMap(value => {
    const plan = object(value);
    return plan === undefined ? [] : [
      ...sessionsOf(plan).filter((session): session is string => typeof session === 'string'),
      ...array(plan.evidence).flatMap(evidence => evidenceSession(evidence) ?? []),
    ];
  });
}

function redactInstruction(instruction: string, deleted: ReadonlySet<string>, removedPlans: ReadonlySet<string>): string {
  const boundary = `\n\n${PLAN_CURATION_MATERIAL}\n\n`;
  const start = instruction.indexOf(boundary);
  if (start < 0) {
    if (removedPlans.size > 0) throw new Error('A plan instruction has no material section');
    return [...deleted].reduce((text, session) => text
      .replaceAll(JSON.stringify(EVIDENCE_PREFIX + session), JSON.stringify(EVIDENCE_PREFIX + REDACTED_SESSION))
      .replaceAll(JSON.stringify(session), JSON.stringify(REDACTED_SESSION)), instruction);
  }
  const offset = start + boundary.length;
  const material: unknown = JSON.parse(instruction.slice(offset));
  if (!Array.isArray(material)) throw new Error('Plan instruction material is not a list');
  const kept = material.filter(value => {
    const key = object(value)?.plan_id;
    return typeof key !== 'string' || !removedPlans.has(key);
  });
  const masked = JSON.stringify(kept, (_key, value: unknown) => {
    if (typeof value !== 'string') return value;
    if (deleted.has(value)) return REDACTED_SESSION;
    return deleted.has(evidenceSession(value) ?? '') ? EVIDENCE_PREFIX + REDACTED_SESSION : value;
  }, 1);
  return instruction.slice(0, offset) + masked;
}

export function redactPlanAssignment(row: Row, deleted: readonly string[]): void {
  const held = assignmentOf(row);
  if (held === undefined || deleted.length === 0) return;
  const erased = new Set(deleted);
  const matches = (value: unknown) => typeof value === 'string' && erased.has(value);
  const removedPlans = new Set<string>();
  held.assignment.plans = held.plans.filter(value => {
    const plan = object(value);
    if (plan === undefined) return true;
    // The plan writer is first; subsequent sessions are related evidence.
    if (typeof plan.key === 'string' && matches(sessionsOf(plan)[0])) {
      removedPlans.add(plan.key);
      return false;
    }
    if (Array.isArray(plan.sessions)) plan.sessions = plan.sessions.filter(session => !matches(session));
    else if (matches(plan.sessions)) plan.sessions = [];
    if (Array.isArray(plan.evidence)) plan.evidence = plan.evidence.filter(evidence => !matches(evidenceSession(evidence)));
    return true;
  });
  row.run_context = JSON.stringify(held.context);
  if (typeof row.instruction === 'string') row.instruction = redactInstruction(row.instruction, erased, removedPlans);
}

const plans = (row: string) => `json_each(CASE WHEN json_valid(${row}.run_context) THEN ${row}.run_context END,'$.planCuration.plans') p`;
const fields = [['sessions', ''], ['evidence', EVIDENCE_PREFIX]] as const;
const safePlan = "CASE WHEN p.type='object' THEN p.value END";

export const planAssignmentTombstoned = (row: string) => `${row}.task='${PLAN_CURATION_TASK}' AND EXISTS (
  SELECT 1 FROM ${plans(row)} WHERE p.type='object' AND (${fields.map(([field, prefix]) =>
    `EXISTS(SELECT 1 FROM json_each(${safePlan},'$.${field}') j
      CROSS JOIN session_tombstones z WHERE j.type='text' AND z.project_id=${row}.project_id
      AND z.session_id=substr(j.value,${prefix.length + 1})${prefix === '' ? '' : ` AND substr(j.value,1,${prefix.length})='${prefix}'`})`).join(' OR ')}))`;
