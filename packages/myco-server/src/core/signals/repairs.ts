/**
 * What Myco can do about a signal once a person says yes. Each repair asks the part of Myco that owns the work to start
 * it, exactly as that part's own page would, and names what was started. How it went is read from that owner afterwards
 * and never copied, and only the signal's own check says that it is over.
 */
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import type { RepairState, SignalFacts } from '@goondocks/myco-shared/signals';
import { administrationOperations } from '../../auth/administration.js';
import { projectKey, type ReadScope } from '../../auth/authorization.js';
import { membershipRevisionOf } from '../../db/identity/project-memberships.js';
import { learnedSession } from '../../db/learning/manual.js';
import { runStatuses } from '../../db/runs/status.js';
import { requestOutcomes, readServerUpdates } from '../../db/server-updates/requests.js';
import { STARTING, type DecisionRow } from '../../db/signals/decisions.js';
import { possiblyStuck } from '@goondocks/myco-shared/server-update-words';
import type { ServerEnv } from '../adapters.js';
import { DISPATCH_REFUSAL_MESSAGE } from '../harness.js';
import { dispatchForMember } from '../member-dispatch.js';
import { serverUpdates } from '../server-updates.js';
import { maintenanceStatus, runMaintenance, type MaintenanceRecords } from '../store-maintenance.js';

/** The administrator who decides, and the Project the decision admitted when the signal is of one. */
export interface Decider {
  env: ServerEnv; scope: ReadScope | null; memberId: string; origin: string; now: number;
  /** The record a store check writes, which outlasts the request that started it. */
  maintenance?: MaintenanceRecords;
}
/** What a repair started, by a reference its owner answers for, null where it is done already; or why nothing was. */
export type Started = { ref: string | null } | { refused: string };

const NOTHING_NEW = 'Nothing has changed since it last ran, so there is nothing to run.';
const CHANGED = 'Something changed meanwhile, so nothing was done. Look at it again.';

/** Starts a task again in the Project the signal is of, for the session the run `runId` was to learn from where it was one's. */
export async function startTask({ env, scope, memberId, origin, now }: Decider, { task = MAP_TASK, runId }: { task?: string; runId?: string }): Promise<Started> {
  if (scope === null) return { refused: CHANGED };
  const session = runId === undefined ? null : await learnedSession(env.db, projectKey(scope).projectId, runId);
  const result = await dispatchForMember(env, scope, { actor: { memberId, authority: 'admin' }, origin, now, fresh: false }, { task, dryRun: false, ...(session === null ? {} : { session }) });
  if (result.kind === 'started') return 'runId' in result.answer ? { ref: `run:${result.answer.projectId}/${result.answer.runId}` } : { refused: CHANGED };
  if (result.kind === 'refused') return { refused: DISPATCH_REFUSAL_MESSAGE[result.refusal] };
  if (result.kind === 'unchanged') return { refused: NOTHING_NEW };
  if (result.kind === 'daily_limit') return { refused: `It has started ${result.perDay} times in the last 24 hours, which is all it may.` };
  return { refused: 'It can’t be started by hand here.' };
}

export async function runCheck({ env, now, maintenance }: Decider, { check }: SignalFacts['store_check']): Promise<Started> {
  const answer = await runMaintenance(env, check, 'owner', now, { records: maintenance });
  return answer.outcome === 'refused' ? { refused: answer.reason } : { ref: `check:${check}/${answer.record.runId}` };
}

/** Asks for the update that failed again, for the same release. */
export async function updateAgain({ env, memberId, now }: Decider): Promise<Started> {
  const last = (await readServerUpdates(env.db, now)).lastRequest;
  if (last === null) return { refused: CHANGED };
  const receipt = await serverUpdates.requestUpdate({ env, memberId, now }, { release: last.release, channel: last.channel });
  if (!('error' in receipt)) return { ref: `update:${receipt.id}` };
  return { refused: receipt.cause === 'request_open' ? 'An update is already under way.' : receipt.cause === 'no_operator' ? 'No machine keeps this server up to date, so it is updated by hand.' : CHANGED };
}

export async function addPerson({ env, memberId, now }: Decider, person: SignalFacts['person_held']): Promise<Started> {
  const revision = await membershipRevisionOf(env.db, person.memberId);
  if (revision === null) return { refused: CHANGED };
  const answer = await administrationOperations.addProjectMember({ env, memberId, now, projectId: person.projectId,
    target: () => ({ id: person.memberId, revoked: false, linked: true, membershipRevision: revision }) });
  return 'refused' in answer ? { refused: CHANGED } : { ref: null };
}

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

/** How long a decision may take to start its repair. One that has not said by then is no longer waited for. */
const STARTS_WITHIN_MS = 60_000;

/** What each approved decision came to, by its id. */
export async function outcomesOf(env: ServerEnv, decisions: ReadonlyArray<Pick<DecisionRow, 'id' | 'choice' | 'ref' | 'at'>>, now: number): Promise<ReadonlyMap<string, RepairState>> {
  const approved = decisions.filter(({ choice }) => choice === 'approve');
  const states = await repairStates(env, approved.flatMap(({ ref }) => ref === null || ref === STARTING ? [] : [ref]), now);
  return new Map(approved.map(({ id, ref, at }) => [id, ref === null ? 'worked' : ref === STARTING ? now - at < STARTS_WITHIN_MS ? 'running' : 'unknown' : states.get(ref)!]));
}

/** How soon an open page reads its answer again although nothing stored announced a change: many signals open, clear or are handed over by time alone. */
const READ_AGAIN_MS = 10 * 60_000;
/** When it reads again an answer that tells of these repairs: one that stopped without a word is found out by time too. */
export const readAgainAt = (outcomes: Iterable<RepairState>, now: number): number => now + ([...outcomes].includes('running') ? STARTS_WITHIN_MS : READ_AGAIN_MS);
