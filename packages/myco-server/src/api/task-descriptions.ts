import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectRead, projectSetRead } from '../auth/operation-handler.js';
import { readTaskNames } from '../read/task-descriptions.js';
import { ok } from './scope.js';

const tasksAnswer = (tasks: unknown) => ok({ tasks });

export const handleTaskDescriptions = projectSetRead(dashboardPolicies.processedAcross, () => undefined, ({ taskDescriptions }) => taskDescriptions, tasksAnswer);
export const handleTaskNames = projectSetRead(dashboardPolicies.processedAcross, () => undefined, () => async () => readTaskNames(), tasksAnswer);

/**
 * `GET /api/tasks/start?project=&task=`: what starting a task by hand in one
 * Project would do now, and the caller's own day of runs of it, as the dispatch
 * would count it. Nothing is dispatched or recorded.
 */
export const handleTaskStartPreview = projectRead(dashboardPolicies.taskStart, ({ searchParams }) => searchParams.get('task') ?? '', ({ taskStart }) => taskStart);
