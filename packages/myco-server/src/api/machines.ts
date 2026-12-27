/**
 * The machines on Settings › People and machines and each machine's page: every machine to an admin, and a member's
 * own to a member. A machine is renamed here by an admin, or by the member it belongs to.
 */
import { ownResource } from '../auth/operation-handler.js';
import type { StoppableMachine } from '../auth/own-resources.js';
import type { listMachines, MachineFacts } from '../read/machines.js';
import { displayName, DISPLAY_NAME_MAX } from './display-name.js';
import { paging } from './sessions.js';
import { badRequest, notFound, ok } from './scope.js';

/** A machine summary with the caller's credential Stop decision. */
export type DashboardMachineRow = StoppableMachine & { stopReason: string | null };
export type DashboardMachinesAnswer = Omit<Awaited<ReturnType<typeof listMachines>>, 'machines'> & { machines: DashboardMachineRow[] };

/** `GET /api/machines/{machineId}`: one machine in the caller's scope with its Stop decision, or null when it has none there. */
export interface DashboardMachineAnswer { machine: DashboardMachineRow | null; contactFacts: MachineFacts }

const stopWords = (machine: StoppableMachine): DashboardMachineRow =>
  ({ ...machine, stopReason: machine.canStop ? null : "Only the owner can stop the owner's machines. You can stop your own." });

export const handleMachines = ownResource('machines', ({ searchParams }) => paging({ searchParams }),
  result => ok({ ...result, machines: result.machines.map(stopWords) } satisfies DashboardMachinesAnswer));

/**
 * One machine, as a page of them carries it, or null: a machine id with no sign-in the caller may see is an ordinary
 * answer (a runner nobody signed in on has none), and another member's machine answers as an unknown one does.
 */
export const handleMachine = ownResource('machine', ({ machineId }) => ({ machineId }),
  found => ok({ machine: found && stopWords(found.machine), contactFacts: found?.contactFacts ?? 'ready' } satisfies DashboardMachineAnswer));

/** A claim's events across its credential history, in one bounded merged page. */
export const handleMachineActivity = ownResource('machineActivity', ({ searchParams }) => {
  const page = paging({ searchParams });
  if (page instanceof Response) return page;
  return page.cursor !== undefined && !/^[0-9]+:[^:]+:.+$/.test(page.cursor) ? badRequest('malformed cursor') : page;
});

/** Stop every live credential on a machine through the credential revocation authority. */
export const handleStopMachine = ownResource('stopMachine', () => undefined);

/** Rename a machine. Another member's machine answers as an unknown one does, so the answer tells no one which ids exist. */
export const handleRenameMachine = ownResource('renameMachine', ({ form, fields }) => {
  if (form !== 'object') return badRequest('body must be a JSON object');
  const name = displayName(fields.label);
  return name === null ? badRequest(`label must be 1 to ${DISPLAY_NAME_MAX} printable characters`) : { name };
}, renamed => renamed === null ? notFound() : ok(renamed));
