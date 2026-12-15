import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { readSetupCompletion, readSetupIdentity, readSetupProgress, recordSetupCompletion, type SetupIdentity, type SetupObservations } from '../db/identity/setup.js';
import { machineScope } from './machines.js';
import { ok } from './scope.js';

export type SetupStepId = 'owner' | 'sign-in' | 'machine' | 'project' | 'repository-access' | 'capture' | 'runner' | 'work' | 'storage-plan' | 'project-capture';
export interface SetupStep { id: SetupStepId; done: boolean }

/**
 * What Get started answers. Once complete it stays complete, with the time it first was, and nothing is observed again;
 * until then, the viewer's steps in order and the facts their words need.
 */
export type SetupAnswer = { scope: SetupScope } & (
  | { complete: true; completedAt: number }
  | { complete: false; steps: SetupStep[]; viewerIsOwner: boolean; repositoriesConnected: number | null; queuedWithoutRunner: boolean });
/** Whose Get started the answer speaks for: the Deployment's, which every administrator shares, or this member's own. */
export type SetupScope = 'deployment' | 'member';

/** The one definition of Get started's steps: an administrator's set up the Deployment, a member's their own machine and capture. */
export function setupSteps(observed: SetupObservations & SetupIdentity, admin: boolean): SetupStep[] {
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
    ...(observed.storagePlanStated === null ? {} : { 'storage-plan': observed.storagePlanStated }),
  } : { machine, 'project-capture': observed.liveCapture };
  return Object.entries(done).map(([id, value]) => ({ id: id as SetupStepId, done: value === true }));
}

/** Observations expose no account or credential material, and none is read once completion is stored. */
export async function handleSetup(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const scope = machineScope(ctx);
  const whose: SetupScope = scope.all ? 'deployment' : 'member';
  const completedAt = await readSetupCompletion(env.db, scope);
  if (completedAt !== null) return ok({ scope: whose, complete: true, completedAt } satisfies SetupAnswer);
  const [observations, identity] = await Promise.all([
    readSetupProgress(env, scope, ctx.now),
    readSetupIdentity(env.db, ctx.member.id),
  ]);
  const steps = setupSteps({ ...observations, ...identity }, scope.all);
  if (steps.every(step => step.done)) {
    const recorded = await recordSetupCompletion(env.db, ctx.member.id, scope, ctx.now);
    // The viewer's role changed while the steps were read: they were another scope's, so ask again.
    if (recorded === null) return Response.json({ error: 'role_changed' }, { status: 409 });
    return ok({ scope: whose, complete: true, completedAt: recorded } satisfies SetupAnswer);
  }
  const { repositoriesConnected, queuedWithoutRunner } = observations;
  return ok({ scope: whose, complete: false, steps, viewerIsOwner: identity.viewerIsOwner, repositoriesConnected, queuedWithoutRunner } satisfies SetupAnswer);
}
