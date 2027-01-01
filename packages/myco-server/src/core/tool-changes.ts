/**
 * The changes a tool makes to the one Project its call was decided for, over the writers its HTTP routes use.
 *
 * Each entry lowers whom the decision admitted to the writer it needs and answers that one operation, so a handler
 * chooses neither who is writing, nor where, nor what else could be done there.
 */
import type { ProtocolAdmission } from '../auth/authorization.js';
import { sessionNamedByRun } from '../db/runs/lifecycle.js';
import type { ProjectKey } from '../read/scope.js';
import { sessions_sessionHeldByMachine as sessionHeldByMachine } from '../read/catalog/sessions.js';
import type { ServerEnv } from './adapters.js';
import { receivePlan } from './plan-handoff.js';
import { changePlanStatus, savePlan, type SavePlanInput } from './plans.js';
import type { PreparationStore } from './registered-content.js';
import { addSearchQuestion, removeQuestion, requestSearchCheck, type QuestionAsk } from './search-check.js';
import { reportSessionArtifact, type ArtifactReport } from './session-artifacts.js';
import { writeSpore } from './spore-admission.js';
import { answerSporeErase } from './spore-erase.js';

export interface ToolWriter {
  /** `settle` releases a body's upload even once the caller's authority has ended. */
  env: ServerEnv & Pick<PreparationStore, 'settle'>;
  key: ProjectKey;
  caller: ProtocolAdmission['principal'];
  /** The action the decision admitted. */
  action: string;
  now: number;
}

function memberOf({ caller }: ToolWriter) {
  if (caller.kind !== 'member') throw new Error('Expected a member admission');
  return caller;
}

const sporeEdit = (op: 'save' | 'supersede' | 'consolidate' | 'obsolete') => ({ env, key: { projectId }, caller, now }: ToolWriter) => ({
  /** What the run behind the call was assigned and has read of it; null for any other caller. */
  run: caller.kind === 'run' ? { runContext: caller.run.runContext, tokenId: caller.tokenId } : null,
  write: (change: Readonly<Record<string, unknown>>) => writeSpore({ ...change, op }, { env, projectId, now, principal: caller.kind !== 'run' ? caller
    : { kind: 'run', runId: caller.run.id, task: caller.run.task, agentId: caller.run.agentId, sessionId: sessionNamedByRun(caller.run) } }),
});

export const toolChanges = {
  /** A status alone is the member's edit of a shared plan; anything more is what their machine captured. */
  savePlan(writer: ToolWriter) {
    const { env, key, action, now } = writer, { memberId, machineId, tokenId } = memberOf(writer);
    return action === 'status' ? { kind: 'status' as const, change: (id: string, status: string) => changePlanStatus(env, key, id, status, memberId, now) }
      : { kind: 'capture' as const, save: (plan: SavePlanInput) => savePlan(env, { machineId, tokenId }, key, plan, now) };
  },
  /** Only a session the member's own machine holds takes a report; any other answers as one nobody holds. */
  reportOutcome(writer: ToolWriter) {
    const { env: { db }, key, now } = writer, { memberId, machineId } = memberOf(writer);
    return { report: async (artifact: Omit<ArtifactReport, 'author' | 'reportedAt'>) => await sessionHeldByMachine(db, key, artifact.sessionId, machineId)
      ? reportSessionArtifact(db, key, { ...artifact, author: memberId, reportedAt: now }) : { outcome: 'no_session' as const } };
  },
  /** Answers the plan and, where it carries a handoff, keeps which session gave the work to this one. */
  receivePlan(writer: ToolWriter) {
    const { env, key, now } = writer, { machineId } = memberOf(writer);
    return { receive: async (planKey: string, sessionId: string) => await sessionHeldByMachine(env.db, key, sessionId, machineId)
      ? receivePlan(env, key, { planKey, sessionId, now }) : 'no_session' as const };
  },
  saveSpore: sporeEdit('save'),
  supersedeSpore: sporeEdit('supersede'),
  consolidateSpores: sporeEdit('consolidate'),
  obsoleteSpore: sporeEdit('obsolete'),
  addSearchQuestion: ({ env, key, now }: ToolWriter) => ({ add: (ask: QuestionAsk) => addSearchQuestion(env, key, ask, now) }),
  removeSearchQuestion: ({ env, key }: ToolWriter) => ({ remove: (id: string) => removeQuestion(env, key, id) }),
  requestSearchCheck: ({ env, key, now }: ToolWriter) => ({ request: () => requestSearchCheck(env, key, now) }),
  eraseSpore(writer: ToolWriter) {
    const { env, key, now } = writer, { memberId } = memberOf(writer);
    return { erase: (target: { id: string; revision: number }) => answerSporeErase({ env, ...key, ...target, memberId, now }) };
  },
};

export type ToolChangeName = keyof typeof toolChanges;
/** The one operation a change's handler is given. */
export type ToolChange<N extends ToolChangeName> = Readonly<ReturnType<(typeof toolChanges)[N]>>;
