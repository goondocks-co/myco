import { admissionForTask, RETAINED_TASKS } from '../../core/task-catalogue.js';
import { capabilityOnSql, projectAcceptsWorkSql } from '../settings/admission.js';

/** Whether the Project the SQL expression `project` names accepts `task`'s work now: live, with the task's capability on. */
export function taskAcceptedSql(project: string, task: string): string {
  const gate = admissionForTask(task);
  return gate?.kind === 'capability' ? capabilityOnSql(project, `'${gate.capability}'`) : projectAcceptsWorkSql(project);
}

/** The same for a task read from the row: the SQL expression `task` names it, and a task this server does not serve is accepted nowhere. */
export const rowTaskAcceptedSql = (project: string, task: string): string =>
  `CASE ${task} ${RETAINED_TASKS.map((name) => `WHEN '${name}' THEN ${taskAcceptedSql(project, name)}`).join(' ')} ELSE 0 END`;
