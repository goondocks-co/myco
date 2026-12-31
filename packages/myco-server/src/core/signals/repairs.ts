/**
 * What Myco can do about a signal once a person says yes. Each repair asks the part of Myco that owns the work to start
 * it, exactly as that part's own page would, under an id the decision gives it. How it went is read from that owner
 * afterwards and never copied, and only the signal's own check says that it is over.
 */
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import type { RepairState, SignalFacts } from '@goondocks/myco-shared/signals';
import { administrationOperations } from '../../auth/administration.js';
import { projectKey, type ReadScope } from '../../auth/authorization.js';
import { membershipRevisionOf } from '../../db/identity/project-memberships.js';
import { learnedSession } from '../../db/learning/manual.js';
import { runStatuses } from '../../db/runs/status.js';
import { requestOutcomes, readServerUpdates } from '../../db/server-updates/requests.js';
import type { DecisionRow } from '../../db/signals/decisions.js';
import { possiblyStuck } from '@goondocks/myco-shared/server-update-words';
import type { ServerEnv } from '../adapters.js';
import { RUN_ID_PREFIX } from '../../constants.js';
import { DISPATCH_REFUSAL_MESSAGE } from '../harness.js';
import { dispatchForMember } from '../member-dispatch.js';
import { requestUpdate } from '../server-updates.js';
import { maintenanceStatus, runMaintenance, type MaintenanceRecords } from '../store-maintenance.js';

/** The administrator who decides, and the Project the decision admitted when the signal is of one. */
export interface Decider {
  env: ServerEnv; scope: ReadScope | null; memberId: string; origin: string; now: number;
  /** The record a store check writes, which outlasts the request that started it. */
  maintenance?: MaintenanceRecords;
}
/**
 * One repair. What it starts carries the id it is given, so the decision names it before it exists (`ref`, which its owner
 * answers for) and nothing has to be written once it runs. One without a `ref` is done when it returns.
 */
export interface Repair<Facts> {
  ref?(facts: Facts, id: string): string;
  /** Null once it is started or done, or why nothing was. */
  run(by: Decider, facts: Facts, id: string): Promise<{ refused: string } | null>;
}

const NOTHING_NEW = 'Nothing has changed since it last ran, so there is nothing to run.';
const CHANGED = 'Something changed meanwhile, so nothing was done. Look at it again.';

/** Starts a task again in the Project the signal is of, for the session the run `runId` was to learn from where it was one's. */
export const startTask: Repair<{ projectId: string; task?: string; runId?: string }> = {
  ref: ({ projectId }, id) => `run:${projectId}/${RUN_ID_PREFIX}${id}`,
  async run({ env, scope, memberId, origin, now }, { task = MAP_TASK, runId }, id) {
    if (scope === null) return { refused: CHANGED };
    const session = runId === undefined ? null : await learnedSession(env.db, projectKey(scope).projectId, runId);
    const result = await dispatchForMember(env, scope, { actor: { memberId, authority: 'admin' }, origin, now, fresh: false },
      { task, dryRun: false, runId: `${RUN_ID_PREFIX}${id}`, ...(session === null ? {} : { session }) });
    if (result.kind === 'started') return null;
    if (result.kind === 'refused') return { refused: DISPATCH_REFUSAL_MESSAGE[result.refusal] };
    if (result.kind === 'unchanged') return { refused: NOTHING_NEW };
    if (result.kind === 'daily_limit') return { refused: `It has started ${result.perDay} times in the last 24 hours, which is all it may.` };
    return { refused: 'It can’t be started by hand here.' };
  },
};

export const runCheck: Repair<SignalFacts['store_check']> = {
  ref: ({ check }, id) => `check:${check}/${id}`,
  async run({ env, now, maintenance }, { check }, id) {
    const answer = await runMaintenance(env, check, 'owner', now, { records: maintenance, runId: id });
    return answer.outcome === 'refused' ? { refused: answer.reason } : null;
  },
};

/** Asks for the update that failed again, for the same release. */
export const updateAgain: Repair<unknown> = {
  ref: (_facts, id) => `update:${id}`,
  async run({ env, memberId, now }, _facts, id) {
    const last = (await readServerUpdates(env.db, now)).lastRequest;
    if (last === null) return { refused: CHANGED };
    const receipt = await requestUpdate({ env, memberId, now }, { release: last.release, channel: last.channel }, id);
    if (!('error' in receipt)) return null;
    return { refused: receipt.cause === 'request_open' ? 'An update is already under way.' : receipt.cause === 'no_operator' ? 'No machine keeps this server up to date, so it is updated by hand.' : CHANGED };
  },
};

export const addPerson: Repair<SignalFacts['person_held']> = {
  async run({ env, memberId, now }, person) {
    const revision = await membershipRevisionOf(env.db, person.memberId);
    if (revision === null) return { refused: CHANGED };
    const answer = await administrationOperations.addProjectMember({ env, memberId, now, projectId: person.projectId,
      target: () => ({ id: person.memberId, revoked: false, linked: true, membershipRevision: revision }) });
    return 'refused' in answer ? { refused: CHANGED } : null;
  },
};

const CAME_TO: Readonly<Record<string, RepairState>> = { pending: 'running', queued: 'running', running: 'running', completed: 'worked' };
const listed = (refs: readonly string[], of: string): string[] => refs.flatMap((ref) => ref.startsWith(`${of}:`) ? [ref.slice(of.length + 1)] : []);

/** How each repair stands now, by the reference it was started under, as the part that owns it says. One it no longer knows is `unknown`. */
async function repairStates(env: ServerEnv, refs: readonly string[], now: number): Promise<ReadonlyMap<string, RepairState>> {
  const states = new Map<string, RepairState>(refs.map((ref) => [ref, 'unknown']));
  const [runs, updates, checks] = [listed(refs, 'run'), listed(refs, 'update'), listed(refs, 'check')];
  if (runs.length > 0) for (const { ref, status } of await runStatuses(env.db, runs)) states.set(`run:${ref}`, CAME_TO[status] ?? 'failed');
  if (updates.length > 0) for (const request of await requestOutcomes(env.db, updates)) {
    const { id, state, result } = request;
    states.set(`update:${id}`, state === 'cancelled' || possiblyStuck(request, now) ? 'failed' : result === null ? 'running' : result === 'updated' || result === 'no_update' ? 'worked' : 'failed');
  }
  if (checks.length > 0) for (const { check, latest, running } of await maintenanceStatus(env, now)) {
    if (latest !== null) states.set(`check:${check}/${latest.runId}`, running ? 'running' : latest.state === 'healthy' ? 'worked' : 'failed');
  }
  return states;
}

/** How long a decision may take to start its repair. One that nothing is known of by then is no longer waited for. */
const STARTS_WITHIN_MS = 60_000;

/** What each approved decision came to, by its id. */
export async function outcomesOf(env: ServerEnv, decisions: ReadonlyArray<Pick<DecisionRow, 'id' | 'choice' | 'ref' | 'at'>>, now: number): Promise<ReadonlyMap<string, RepairState>> {
  const approved = decisions.filter(({ choice }) => choice === 'approve');
  const states = await repairStates(env, approved.flatMap(({ ref }) => ref === null ? [] : [ref]), now);
  return new Map(approved.map(({ id, ref, at }) => {
    const state = ref === null ? 'worked' : states.get(ref)!;
    return [id, state === 'unknown' && now - at < STARTS_WITHIN_MS ? 'running' : state];
  }));
}

/** How soon an open page reads its answer again although nothing stored announced a change: many signals open, clear or are handed over by time alone. */
const READ_AGAIN_MS = 10 * 60_000;
/** When it reads again an answer that tells of these repairs: one that stopped without a word is found out by time too. */
export const readAgainAt = (outcomes: Iterable<RepairState>, now: number): number => now + ([...outcomes].includes('running') ? STARTS_WITHIN_MS : READ_AGAIN_MS);
