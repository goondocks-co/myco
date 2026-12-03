type Row = Record<string, unknown>;

const EVIDENCE_PREFIX = 'session:';
const REDACTED_SESSION = '[deleted session]';
export const PLAN_CURATION_TASK = 'curate-plans';

function assignmentOf(row: Row): { context: Row; plans: Row[] } | undefined {
  if (row.task !== PLAN_CURATION_TASK || typeof row.run_context !== 'string') return;
  try {
    const context = JSON.parse(row.run_context);
    if (context?.planCuration?.kind === 'plan-curation' && Array.isArray(context.planCuration.plans)) {
      return { context, plans: context.planCuration.plans };
    }
  } catch { /* Invalid legacy JSON carries no assignment. */ }
}

const array = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const evidenceSession = (value: unknown) => typeof value === 'string' && value.startsWith(EVIDENCE_PREFIX)
  ? value.slice(EVIDENCE_PREFIX.length) : undefined;

export function planAssignmentSessions(row: Row): string[] {
  return (assignmentOf(row)?.plans ?? []).flatMap(plan => [
    ...array(plan?.sessions).filter((value): value is string => typeof value === 'string'),
    ...array(plan?.evidence).flatMap(value => evidenceSession(value) ?? []),
  ]);
}

export function maskPlanInstruction(instruction: string, deleted: readonly string[]): string {
  return deleted.reduce((text, session) => text
    .replaceAll(JSON.stringify(`${EVIDENCE_PREFIX}${session}`), JSON.stringify(`${EVIDENCE_PREFIX}${REDACTED_SESSION}`))
    .replaceAll(JSON.stringify(session), JSON.stringify(REDACTED_SESSION)), instruction);
}

export function redactPlanAssignment(row: Row, deleted: readonly string[]): void {
  const assignment = assignmentOf(row);
  if (assignment === undefined || deleted.length === 0) return;
  const erased = new Set(deleted);
  for (const plan of assignment.plans) {
    if (Array.isArray(plan?.sessions)) plan.sessions = plan.sessions.filter(session => !erased.has(session));
    if (Array.isArray(plan?.evidence)) plan.evidence = plan.evidence.filter(record => !erased.has(evidenceSession(record) ?? ''));
  }
  row.run_context = JSON.stringify(assignment.context);
  if (typeof row.instruction === 'string') row.instruction = maskPlanInstruction(row.instruction, deleted);
}

const plansPath = '$.planCuration.plans';
const safeContext = (row: string) => `CASE WHEN json_valid(${row}.run_context) THEN ${row}.run_context END`;
const plans = (row: string) => `json_each(${safeContext(row)}, '${plansPath}') p`;
const fields = [['sessions', ''], ['evidence', EVIDENCE_PREFIX]] as const;
const typedPlan = "p.type='object'";
const safePlan = 'CASE WHEN p.type=\'object\' THEN p.value END';

export const planAssignmentOwns = (row: string, deletedSession: string) => `${row}.task='${PLAN_CURATION_TASK}' AND EXISTS (
  SELECT 1 FROM ${plans(row)} WHERE ${typedPlan} AND (${fields.map(([field, prefix]) =>
    `EXISTS(SELECT 1 FROM json_each(${safePlan},'$.${field}') j WHERE j.type='text' AND j.value='${prefix}'||${deletedSession})`).join(' OR ')}))`;

export const planAssignmentTombstoned = (row: string) => `${row}.task='${PLAN_CURATION_TASK}' AND EXISTS (
  SELECT 1 FROM ${plans(row)} WHERE ${typedPlan} AND (${fields.map(([field, prefix]) =>
    `EXISTS(SELECT 1 FROM json_each(${safePlan},'$.${field}') j
      CROSS JOIN session_tombstones z WHERE j.type='text' AND z.project_id=${row}.project_id
      AND z.session_id=substr(j.value,${prefix.length + 1})${prefix === '' ? '' : ` AND substr(j.value,1,${prefix.length})='${prefix}'`})`).join(' OR ')}))`;

export function redactPlanAssignmentSql(row: string, deletedSession: string): string {
  const edited = fields.reduce<string>((plan, [field, prefix]) => `CASE WHEN json_type(${safePlan},'$.${field}')='array'
    THEN json_set(${plan},'$.${field}',json((SELECT json_group_array(j.value ORDER BY j.key) FROM json_each(${safePlan},'$.${field}') j
      WHERE j.value IS NOT '${prefix}'||${deletedSession}))) ELSE ${plan} END`, 'p.value');
  return `json_set(${row}.run_context,'${plansPath}',json((SELECT json_group_array(
    json(CASE WHEN p.type='object' THEN ${edited} WHEN p.type='array' THEN p.value ELSE json_quote(p.value) END) ORDER BY p.key) FROM ${plans(row)})))`;
}

export const maskPlanInstructionSql = (value: string, session: string) =>
  `replace(replace(${value},json_quote('${EVIDENCE_PREFIX}'||${session}),json_quote('${EVIDENCE_PREFIX}${REDACTED_SESSION}')),json_quote(${session}),json_quote('${REDACTED_SESSION}'))`;
