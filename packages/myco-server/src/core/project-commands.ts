import type { ServerEnv } from './adapters.js';
import { projectKey, type ReadScope } from '../auth/authorization.js';
import { issueExternalGrant, revokeExternalGrant, rotateExternalGrant } from '../auth/grants.js';
import { removeProject } from '../db/storage/project-removal.js';
import { unarchiveProject } from '../db/storage/projects.js';
import { archiveProject, renameProject } from '../db/storage/s2a3.js';
import { plans_planInSession as planInSession } from '../read/catalog/plans.js';
import { sessions_sessionInScope as sessionInScope } from '../read/catalog/sessions.js';
import { emit } from '../telemetry.js';
import { connectByPerson } from './github-app-connect.js';
import { changePlanStatus } from './plans.js';
import { releaseProvenance, type ReleaseProvenanceWrite } from './release-provenance.js';
import { projectRepositories, type RepositoryConnectionWrite } from './repositories.js';
import { addSearchQuestion, removeQuestion, requestSearchCheck, type QuestionAsk } from './search-check.js';
import { endSession } from './session-end.js';
import { writerFor } from './settings-writer.js';
import { SPORE_ERASED, writeSpore } from './spore-admission.js';
import { sporeArticle } from './spore-article.js';
import { undoSporeCuration } from './spore-curation-undo.js';
import { answerSporeErase } from './spore-erase.js';
import { titleSession } from './titling.js';
import { deleteOwnSessions, tombstoneOwnSession, tombstoneSession } from './tombstones.js';

/** The admitted Project and member a command acts for, with the store that carries their authority. */
export interface ProjectActor {
  env: ServerEnv;
  scope: ReadScope;
  memberId: string;
  /** Whether they administer the server. */
  admin: boolean;
  origin: string;
  now: number;
}

type SporeOutcome = Record<string, unknown> & { ok?: false; error?: unknown; code?: unknown; status?: unknown; revision?: unknown };

/** Writes the member's change through the tools' spore writer and reads the spore as it stands after it. */
async function changeSpore({ env, scope, memberId, now }: ProjectActor, sporeId: string, change: Parameters<typeof writeSpore>[0]) {
  const key = projectKey(scope);
  const outcome = await writeSpore(change, { env, projectId: key.projectId, now, principal: { kind: 'member', memberId, machineId: null } }) as SporeOutcome;
  if (outcome.ok !== false) return { kind: 'changed', article: await sporeArticle(env, key, sporeId) } as const;
  if (outcome.error === 'spore_id not found') return { kind: 'absent' } as const;
  if (outcome.code === SPORE_ERASED) return { kind: 'erased' } as const;
  if (outcome.error === 'stale') return { kind: 'stale', status: outcome.status, revision: outcome.revision } as const;
  return { kind: 'invalid', reason: String(outcome.reason ?? outcome.error) } as const;
}

async function wakeForDeletion(env: ServerEnv): Promise<void> {
  try { await env.wake?.(); } catch { /* the clock's floor still wakes the Deployment */ }
}

/** The dashboard's edits of one Project. Each lowers the admitted scope itself, so no caller names the Project it changes. */
export const projectCommands = {
  async archive({ env, scope, memberId, now }: ProjectActor) {
    const { projectId } = projectKey(scope);
    const outcome = await archiveProject(env.db, projectId, memberId, now);
    if (outcome === 'archived') emit({ kind: 'project_archived', projectId, actor: memberId });
    return outcome;
  },

  async unarchive({ env, scope, memberId }: ProjectActor) {
    const { projectId } = projectKey(scope);
    const outcome = await unarchiveProject(env.db, projectId);
    if (outcome === 'restored') emit({ kind: 'project_unarchived', projectId, actor: memberId });
    return outcome;
  },

  /** Cannot be undone; the storage owner refuses it while the Project holds anything. */
  async remove({ env, scope, memberId, now }: ProjectActor) {
    const { projectId } = projectKey(scope);
    const outcome = await removeProject(env.db, projectId, memberId, now);
    if (outcome === 'removed') emit({ kind: 'project_removed', projectId, actor: memberId });
    return outcome;
  },

  async rename({ env, scope, memberId }: ProjectActor, name: string) {
    const { projectId } = projectKey(scope);
    const outcome = await renameProject(env.db, projectId, name);
    if (outcome === 'renamed') emit({ kind: 'project_renamed', projectId, actor: memberId });
    return outcome;
  },

  /** A plan outside the session answers null whatever the edit says. */
  async planStatus({ env, scope, memberId, now }: ProjectActor,
    { sessionId, planKey, edit }: { sessionId: string; planKey: string; edit: { status: string } | { refusal: string } }) {
    const key = projectKey(scope);
    if (!(await planInSession(env.db, key, sessionId, planKey))) return null;
    if ('refusal' in edit) return edit;
    const plan = await changePlanStatus(env, key, planKey, edit.status, memberId, now);
    return plan === null ? null : { plan };
  },

  async title({ env, scope, memberId, origin, now }: ProjectActor, sessionId: string) {
    const key = projectKey(scope);
    if (!(await sessionInScope(env.db, key, sessionId))) return null;
    return titleSession(env, { projectId: key.projectId, sessionId, now, origin }, { mode: 'owner', by: memberId });
  },

  endSession: ({ env, scope, memberId, now }: ProjectActor, sessionId: string) => endSession(env, projectKey(scope), sessionId, now, memberId),

  /** An administrator deletes any session, and a member one that is theirs alone. */
  async deleteSession({ env, scope, memberId, admin, now }: ProjectActor, { sessionId, reason }: { sessionId: string; reason?: string }) {
    const key = projectKey(scope);
    const progress = await (admin ? tombstoneSession(env, key, sessionId, memberId, now, reason)
      : tombstoneOwnSession(env, { projectId: key.projectId, sessionId, by: memberId, reason, now }));
    if (progress !== null && progress !== 'not_only_theirs') await wakeForDeletion(env);
    return progress;
  },

  /** Deletes those of the sessions that are the member's alone, whoever asks. */
  async deleteOwnSessions({ env, scope, memberId, now }: ProjectActor, sessionIds: readonly string[]) {
    const outcome = await deleteOwnSessions(env, projectKey(scope), sessionIds, memberId, now);
    if (outcome.deleted > 0) await wakeForDeletion(env);
    return outcome;
  },

  issueGrant: ({ env, scope, memberId, now }: ProjectActor, { label, ttlDays }: { label: string | null; ttlDays: number }) =>
    issueExternalGrant(env.db, projectKey(scope), label, memberId, now, ttlDays),

  rotateGrant: ({ env, scope, memberId, now }: ProjectActor, { grantId, ttlDays }: { grantId: string; ttlDays?: number }) =>
    rotateExternalGrant(env.db, projectKey(scope), grantId, memberId, now, ttlDays),

  revokeGrant: ({ env, scope, memberId, now }: ProjectActor, grantId: string) => revokeExternalGrant(env.db, projectKey(scope), grantId, memberId, now),

  undoCuration: ({ env, scope, memberId, now }: ProjectActor, unitId: string) =>
    undoSporeCuration(env.db, { ...projectKey(scope), unitId, actor: memberId, now }),

  retireSpore: (actor: ProjectActor, { sporeId, reason, revision }: { sporeId: string; reason: string; revision: number }) =>
    changeSpore(actor, sporeId, { op: 'obsolete', id: sporeId, reason, expect_status: 'active', expect_revision: revision }),

  restoreSpore: (actor: ProjectActor, { sporeId, revision }: { sporeId: string; revision: number }) =>
    changeSpore(actor, sporeId, { op: 'restore', id: sporeId, expect_revision: revision }),

  setCapability: ({ env, scope, memberId, now }: ProjectActor, { capability, enabled, revision }: { capability: string; enabled: boolean; revision: number }) =>
    writerFor(env).setCapability(projectKey(scope).projectId, capability, enabled, memberId, now, revision),

  saveRepository: ({ env, scope, memberId, now }: ProjectActor, input: RepositoryConnectionWrite) =>
    projectRepositories(env).save(projectKey(scope).projectId, input, memberId, now),

  connectRepository: ({ env, scope, memberId, now }: ProjectActor) => connectByPerson(env, now, projectKey(scope).projectId, memberId),

  removeRepository: ({ env, scope, memberId, now }: ProjectActor, revision: string) =>
    projectRepositories(env).remove(projectKey(scope).projectId, revision, memberId, now),

  saveReleaseTracking: ({ env, scope, memberId, now }: ProjectActor, input: ReleaseProvenanceWrite) =>
    releaseProvenance(env.db).save(projectKey(scope).projectId, input, memberId, now),

  /** Asks for a check on the next tick and wakes the Deployment; the check itself runs in the job, inside its budget. Null while tracking is off. */
  async requestReleaseCheck({ env, scope, now }: ProjectActor) {
    const { projectId } = projectKey(scope);
    const tracking = releaseProvenance(env.db);
    if (!await tracking.requestCheck(projectId, now)) return null;
    await env.wake?.().catch(() => undefined);
    return tracking.describe(projectId);
  },

  addSearchQuestion: ({ env, scope, now }: ProjectActor, ask: QuestionAsk) => addSearchQuestion(env, projectKey(scope), ask, now),
  removeSearchQuestion: ({ env, scope }: ProjectActor, id: string) => removeQuestion(env, projectKey(scope), id),
  requestSearchCheck: ({ env, scope, now }: ProjectActor) => requestSearchCheck(env, projectKey(scope), now),

  eraseSpore: ({ env, scope, memberId, now }: ProjectActor, target: { id: string; revision: number }) =>
    answerSporeErase({ env, ...projectKey(scope), ...target, memberId, now }),
};

type Commands = typeof projectCommands;
export type ProjectCommand = keyof Commands;
export type CommandInput<N extends ProjectCommand> = Parameters<Commands[N]> extends [unknown, infer Input] ? Input : undefined;
export type CommandResult<N extends ProjectCommand> = Awaited<ReturnType<Commands[N]>>;
