import type { ServerEnv } from './adapters.js';
import type { AdmittedProjects, MachineScope } from '../read/scope.js';
import { readOwnerLinked, readSetupCompletion, readSetupProgress, recordSetupCompletion, type SetupObservations } from '../db/identity/setup.js';

export type SetupStepId = 'owner' | 'sign-in' | 'machine' | 'project' | 'repository-access' | 'capture' | 'runner' | 'work' | 'storage-plan' | 'project-capture';
export interface SetupStep { id: SetupStepId; done: boolean }

/**
 * What Get started answers. Once complete it stays complete, with the time it first was, and nothing is observed again;
 * until then, the viewer's steps in order and the facts their words need.
 */
export type SetupAnswer = { scope: SetupScope } & (
  | { complete: true; completedAt: number }
  | { complete: false; steps: SetupStep[]; viewerIsOwner: boolean; repositoriesConnected: number | null; runnerInContact: boolean | null; queuedWithoutRunner: boolean });
/** Whose Get started the answer speaks for: the Deployment's, which every administrator shares, or this member's own. */
export type SetupScope = 'deployment' | 'member';

/** The one definition of Get started's steps: an administrator's set up the Deployment, a member's their own machine and capture. */
export function setupSteps(observed: SetupObservations & { ownerLinked: boolean }, admin: boolean): SetupStep[] {
  const machine = observed.machines.signedIn > 0;
  const done: Partial<Record<SetupStepId, boolean>> = admin ? {
    owner: observed.ownerLinked,
    // The admitted dashboard session proves sign-in works.
    'sign-in': true,
    machine,
    project: observed.projects > 0,
    'repository-access': (observed.repositoriesConnected ?? 0) > 0,
    capture: observed.liveCapture,
    runner: (observed.runnersReady ?? 0) > 0,
    work: observed.workProduced,
    ...(observed.storagePlanKnown === null ? {} : { 'storage-plan': observed.storagePlanKnown }),
  } : { machine, 'project-capture': observed.liveCapture };
  return Object.entries(done).map(([id, value]) => ({ id: id as SetupStepId, done: value === true }));
}

/** The member whose Get started is read, as the decision admitted them. */
interface SetupViewer { memberId: string; owner: boolean; machines: MachineScope; admitted: AdmittedProjects; now: number }

/**
 * Observations expose no account or credential material, and none is read once completion is stored. Null when the
 * viewer's role changed while the steps were read: they were another scope's, so ask again.
 */
export async function readSetup(env: ServerEnv, { memberId, owner: viewerIsOwner, machines, admitted, now }: SetupViewer): Promise<SetupAnswer | null> {
  const scope: SetupScope = machines.all ? 'deployment' : 'member';
  const completedAt = await readSetupCompletion(env.db, machines);
  if (completedAt !== null) return { scope, complete: true, completedAt };
  const [observations, ownerLinked] = await Promise.all([readSetupProgress(env, machines, admitted, now), machines.all && readOwnerLinked(env.db)]);
  const steps = setupSteps({ ...observations, ownerLinked }, machines.all);
  if (steps.every(step => step.done)) {
    const recorded = await recordSetupCompletion(env.db, memberId, machines, now);
    return recorded === null ? null : { scope, complete: true, completedAt: recorded };
  }
  const { repositoriesConnected, runnerInContact, queuedWithoutRunner } = observations;
  return { scope, complete: false, steps, viewerIsOwner, repositoriesConnected, runnerInContact, queuedWithoutRunner };
}
