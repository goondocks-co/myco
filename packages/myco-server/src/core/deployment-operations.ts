import { projectKey, type ReadScope } from '../auth/authorization.js';
import { requestReread, rereadJob } from '../db/documents/reread.js';
import { emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import { readAttention, readProjectAttention } from './attention.js';
import { settingsOperations } from './settings-operations.js';
import { writerFor } from './settings-writer.js';

/** The administrator a dashboard operation acts for, and the admitted Project when the request names one. */
export interface DeploymentActor {
  env: ServerEnv;
  scope: ReadScope | null;
  memberId: string;
  now: number;
}

/** Operations on the Deployment, or on the one Project the decision admitted. No caller names the Project again. */
export const deploymentOperations = {
  ...settingsOperations,
  attention: ({ env, scope, now }: DeploymentActor) => scope === null ? readAttention(env, now) : readProjectAttention(env, projectKey(scope), now),

  setLeaf({ env, scope, memberId, now }: DeploymentActor, { leaf, value, revision }: { leaf: string; value: unknown; revision: number }) {
    const writer = writerFor(env);
    return scope === null ? writer.setLeaf(leaf, value, memberId, now, revision)
      : writer.setProjectLeaf(projectKey(scope).projectId, leaf, value, memberId, now, revision);
  },

  resetLeaf: ({ env, memberId, now }: DeploymentActor, { leaf, revision }: { leaf: string; revision: number }) =>
    writerFor(env).resetLeaf(leaf, memberId, now, revision),

  /** Rereads one session of the admitted Project, or every transcript the named agent's parser reads. */
  async reread({ env, scope, memberId, now }: DeploymentActor, asked: { agent: string } | { sessionId: string }) {
    if ('sessionId' in asked && scope === null) throw new Error('A session is reread in an admitted Project');
    const selector = 'agent' in asked ? asked : { ...projectKey(scope!), sessionId: asked.sessionId };
    const job = await requestReread(env.db, selector, memberId, now);
    emit({ kind: 'transcripts_reread_requested', actor: memberId, job: job.id });
    try { await env.wake?.(); } catch { /* the clock's floor still wakes the Deployment */ }
    return job;
  },

  rereadJob: ({ env }: DeploymentActor, id: string) => rereadJob(env.db, id),
};
