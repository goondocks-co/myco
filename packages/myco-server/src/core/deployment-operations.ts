import { projectKey, type ReadScope } from '../auth/authorization.js';
import { requestReread } from '../db/documents/reread.js';
import { emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import type { MaintenanceRecords } from './store-maintenance.js';
import type { SignalChoice, SignalKind } from '@goondocks/myco-shared/signals';
import { readProjectSignals, readSignals } from './signals/answer.js';
import { decide, readDecisions, undo } from './signals/decisions.js';
import { writerFor } from './settings-writer.js';

/** The administrator a dashboard operation acts for, and the admitted Project when the request names one. */
export interface DeploymentActor {
  env: ServerEnv;
  scope: ReadScope | null;
  memberId: string;
  /** Where this Deployment is reached, for the work an operation starts. */
  origin: string;
  now: number;
  /** The record of a store check, where the operation is on the whole Deployment. */
  maintenance?: MaintenanceRecords;
}

/** Operations a request points at the Deployment or at the one Project the decision admitted. No caller names the Project again. */
export const deploymentOperations = {
  signals: ({ env, scope, memberId, now }: DeploymentActor) => scope === null ? readSignals(env, now, memberId) : readProjectSignals(env, projectKey(scope), now, memberId),

  decisions: ({ env, scope, now }: DeploymentActor) => readDecisions(env, scope, now),
  decideSignal: (actor: DeploymentActor, asked: { kind: SignalKind; key: string; seen: string; choice: SignalChoice }) => decide(actor, asked),
  undoDecision: (actor: DeploymentActor, { id }: { id: string }) => undo(actor, id),

  setLeaf({ env, scope, memberId, now }: DeploymentActor, { leaf, value, revision }: { leaf: string; value: unknown; revision: number }) {
    const writer = writerFor(env);
    return scope === null ? writer.setLeaf(leaf, value, memberId, now, revision)
      : writer.setProjectLeaf(projectKey(scope).projectId, leaf, value, memberId, now, revision);
  },

  /** Rereads one session of the admitted Project, or every transcript the named agent's parser reads. */
  async reread({ env, scope, memberId, now }: DeploymentActor, asked: { agent: string } | { sessionId: string }) {
    if ('sessionId' in asked && scope === null) throw new Error('A session is reread in an admitted Project');
    const selector = 'agent' in asked ? asked : { ...projectKey(scope!), sessionId: asked.sessionId };
    const job = await requestReread(env.db, selector, memberId, now);
    emit({ kind: 'transcripts_reread_requested', actor: memberId, job: job.id });
    try { await env.wake?.(); } catch { /* the clock's floor still wakes the Deployment */ }
    return job;
  },
};
