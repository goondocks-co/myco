import { capabilitiesRequiredBy } from '@goondocks/myco-shared/repository';
import type { AdmittedProjects } from '../../read/scope.js';
import { QUEUE_REASON_WORDS, runnerAgentLoginReady, runnerOwnSignInReady, runnerDisplay, storedKeyFailureWords, type RunnerFallbackNotice, type FleetQueue, type QueueReason, type StoredKeyFailureNotice } from '@goondocks/myco-shared/runner-fleet';
import { isStoredKeyFailure } from '@goondocks/myco-shared/run-diagnostic';
import { credentialHoldReason, credentialHoldSlot, holdAgent } from '@goondocks/myco-shared/run-holds';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import type { ServerEnv } from '../../core/adapters.js';
import { readWorkerFleet, fleetReports, type WorkerFleetRow } from '../../core/worker-contacts.js';
import { availableLogin, claimSettings, harnessPreference, previewSelection } from '../../core/worker-selection.js';
import { harnessKeyRecord, harnessKeyState, type RunnerKeyState } from '../../core/secrets.js';
import { emit, classify } from '../../telemetry.js';
import { previewDispatchLoad, previewDispatchLoads, type PreviewRunKey } from './preview.js';
import { read, readSet } from '../index.js';
import { queuedWorkExists } from './queue.js';
import { admissionReady } from './live.js';
import { heldBy, readDispatchLimits, type DispatchLimits, type DispatchLoad } from '../../core/limits.js';
import { applyAgentStandings, memberRunner } from '../../core/agent-standing.js';
import { runnerModelLists } from '../../core/model-catalogs.js';

/** One fleet request shares stored-slot availability only when its viewer may administer sign-in. */
export function fleetSelectionContext(env: ServerEnv, includeSignIn = false, now = Date.now(), member = false) {
  // A member's read judges stored keys by their records and never opens one.
  const keyState = member ? harnessKeyRecord(env.db, now) : includeSignIn ? harnessKeyState(env.db, env.wrappingKey, now)
    : async (): Promise<RunnerKeyState> => ({ availability: false, since: null, probeDue: false });
  const available = async (agent: string, fallback = false) => {
    const key = await keyState(agent);
    return fallback && key.probeDue ? true : key.availability;
  };
  let lists: Promise<Awaited<ReturnType<typeof runnerModelLists>>> | undefined;
  return { includeSignIn, available, keyState, login: availableLogin(available), lists: () => lists ??= runnerModelLists(env.db, now) };
}

/** Selection uses the claim's profile and login rules and receives only stored-login availability. */
export async function previewFleet(env: ServerEnv, task: string, fleet: readonly WorkerFleetRow[], settings: ReadonlyMap<string, string>, includeBusy = false,
  selection = fleetSelectionContext(env)) {
  return previewSelection(task, fleetReports(fleet, includeBusy, await selection.lists()), settings, () => selection.login);
}

/** The current wait for this exact task, using the same fleet and admission facts as the queue. */
export async function fleetTaskReason(env: ServerEnv, task: string, fleet: readonly WorkerFleetRow[], now: number,
  settings: ReadonlyMap<string, string>, limits: DispatchLimits, exclude?: PreviewRunKey, selection = fleetSelectionContext(env)): Promise<QueueReason> {
  const load = await previewDispatchLoad(env.db, task, now, limits.task_runs_per_hour, exclude);
  return (await fleetReasonFromLoad(env, task, fleet, settings, limits, load, selection)).reason;
}

async function fleetReasonFromLoad(env: ServerEnv, task: string, fleet: readonly WorkerFleetRow[], settings: ReadonlyMap<string, string>,
  limits: DispatchLimits, load: DispatchLoad, selection: ReturnType<typeof fleetSelectionContext>): Promise<Omit<FleetQueue['reasons'][number], 'count'>> {
  const { retiredHold } = harnessPreference(settings, task);
  if (retiredHold !== null) return { reason: retiredHold };
  const ceiling = heldBy(load, limits);
  if (ceiling !== null) return { reason: ceiling === 'queue_building' ? 'queue_building' : 'dispatch_ceiling' };
  const idle = await previewFleet(env, task, fleet, settings, false, selection);
  if (idle.executions.length > 0) return { reason: 'ready' };
  const busy = await previewFleet(env, task, fleet, settings, true, selection);
  if (busy.executions.length > 0) return { reason: 'capacity' };
  const keyHold = credentialHoldReason(idle.heldBy) === null ? busy.heldBy : idle.heldBy;
  const credential = selection.includeSignIn ? credentialHoldReason(keyHold) : null;
  if (credential !== null) {
    const keySlot = credentialHoldSlot(keyHold);
    return { reason: credential, ...(keySlot === undefined ? {} : { keySlot }) };
  }
  const agentHold = [idle.heldBy, busy.heldBy].find((holder): holder is string => holder !== null && credentialHoldReason(holder) === null && holdAgent(holder) !== null);
  if (agentHold !== undefined) return { reason: 'agent_unavailable', holder: agentHold };
  const recent = fleet.filter(row => row.recent && (row.runner === null ? row.eligible : row.runner.state !== 'removed'));
  const potential = async (candidate: WorkerFleetRow) => (await previewFleet(env, task, [{ ...candidate, eligible: true,
    offers: candidate.offers?.map(offer => ({ ...offer, authenticated: true })) ?? null,
    runnerDetails: candidate.runnerDetails === undefined ? undefined : { ...candidate.runnerDetails,
      readiness: { ...candidate.runnerDetails.readiness, state: 'ready' } },
  }], settings, true, selection)).executions.length > 0;
  let reason: QueueReason = 'no_runner';
  for (const row of recent) {
    const code = row.runnerDetails?.readiness.code;
    const blocked: QueueReason | null = row.runner?.state === 'paused' ? 'paused'
      : code === 'settling' ? 'settling' : code === 'updating' ? 'updating'
      : code === 'registration' ? 'registration' : row.offers !== null && !row.offers.some(offer => offer.authenticated) ? 'not_signed_in' : null;
    if (blocked !== null && (await potential(row) || (blocked === 'not_signed_in' && row.offers?.length === 0 && row.capabilities !== null
      && capabilitiesRequiredBy(task).every(capability => row.capabilities!.includes(capability))))) {
      reason = blocked;
      break;
    }
    if (row.offers === null || row.capabilities === null || code === 'unknown') reason = 'unavailable';
    else if (reason === 'no_runner') reason = 'model_profile';
  }
  return { reason };
}

/**
 * The current wait for each queued task, by the same rule the queue and the claim decide by: one fleet read serves
 * every task named. A fleet already read for this answer is passed as `fleet`. A read that fails answers every task
 * `unavailable`, never a guess.
 */
export async function fleetWaits(env: ServerEnv, tasks: readonly (string | null)[], now: number, includeSignIn: boolean,
  fleet?: readonly WorkerFleetRow[]): Promise<Map<string | null, { reason: QueueReason; observedAt: number }>> {
  const waits = new Map<string | null, { reason: QueueReason; observedAt: number }>();
  if (tasks.length === 0) return waits;
  try {
    const selection = fleetSelectionContext(env, includeSignIn);
    const [rows, settings, limits] = await Promise.all([fleet ?? fleetAvailability(env, { kind: 'unrestricted' }, now, includeSignIn), claimSettings(env), readDispatchLimits(env)]);
    for (const task of new Set(tasks)) waits.set(task, { reason: task === null ? 'unavailable' : await fleetTaskReason(env, task, rows, now, settings, limits, undefined, selection), observedAt: now });
  } catch (error) {
    emit({ kind: 'fleet_read_failed', errorClass: classify(error) });
    for (const task of new Set(tasks)) waits.set(task, { reason: 'unavailable', observedAt: now });
  }
  return waits;
}

const queuedHeads = read<[], { projectId: string; task: string; count: number; oldest: number | null; id: string }>({
  name: 'runs.fleetQueueHeads', sql: `SELECT project_id AS projectId,task,queued_count AS count,oldest_queued_at AS oldest,oldest_run_id AS id FROM task_runtime WHERE queued_count>0`,
});
/** Each Project/task/origin head supplies its exact queue size and oldest run. */
async function queueProjection(env: ServerEnv, fleet: readonly WorkerFleetRow[], now: number, selection = fleetSelectionContext(env)): Promise<FleetQueue> {
  if (!(await admissionReady(env.db))) {
    const queued = await queuedWorkExists(env.db, { kind: 'unrestricted' });
    return { observedAt: now, state: 'building', count: queued ? null : 0, oldestAt: null,
      reasons: queued ? [{ reason: 'queue_building', count: null }] : [],
      nativeNeedsRunner: queued && env.platform?.name === 'bun' && !fleet.some(row => row.runner?.state === 'enabled') };
  }
  const [[groups], settings, limits] = await Promise.all([
    readSet(env.db, queuedHeads.bind()), claimSettings(env), readDispatchLimits(env),
  ]);
  const reasons = new Map<string, FleetQueue['reasons'][number]>();
  let oldestAt: number | null = null;
  let count = 0;
  const loads = await previewDispatchLoads(env.db, groups.map(group => ({ projectId: group.projectId, runId: group.id, task: group.task })), now, limits.task_runs_per_hour);
  for (const [index, group] of groups.entries()) {
    count += group.count;
    if (group.oldest !== null) oldestAt = oldestAt === null ? group.oldest : Math.min(oldestAt, group.oldest);
    const wait = await fleetReasonFromLoad(env, group.task, fleet, settings, limits, loads[index]!, selection);
    const key = `${wait.reason}:${wait.keySlot ?? ''}:${wait.holder ?? ''}`;
    reasons.set(key, { ...wait, count: (reasons.get(key)?.count ?? 0) + group.count });
  }
  return { observedAt: now, count, oldestAt, reasons: [...reasons.values()],
    nativeNeedsRunner: count > 0 && env.platform?.name === 'bun' && !fleet.some(row => row.runner?.state === 'enabled') };
}

/** Chosen stored sources affect readiness only through their slot's current usability. */
export async function applyFleetSignInAvailability(fleet: readonly WorkerFleetRow[], now: number, keyState: (agent: string) => Promise<RunnerKeyState>): Promise<void> {
  for (const row of fleet) {
    const runner = row.runnerDetails;
    if (runner === undefined || runner.state !== 'enabled' || runner.offers === null) continue;
    const choices = runner.credentialChoices;
    const stored = runner.offers.filter(offer => offer.installed !== false && (choices?.[offer.id] === 'stored' || choices?.[offer.id] === 'stored-first'));
    const states = await Promise.all(stored.map(async offer => [offer, await keyState(offer.id)] as const));
    const failures = states.flatMap(([{ id: agent, ...offer }, { availability: failure, since }]): StoredKeyFailureNotice[] => {
      const slot = HARNESS_CREDENTIALS[agent]?.slot;
      const waiting = choices?.[agent] === 'stored-first' && !runnerOwnSignInReady(offer);
      if (slot == null || failure === true || (!waiting && !(choices?.[agent] === 'stored' && isStoredKeyFailure(failure)))) return [];
      return [{ agent, slot, failure: failure || 'no_key', ...(since === null ? {} : { since }) }];
    });
    const fallbackNotices = states.flatMap(([{ id: agent, ...offer }, { availability, since }]): RunnerFallbackNotice[] => {
      const slot = HARNESS_CREDENTIALS[agent]?.slot;
      if (choices?.[agent] !== 'stored-first' || !runnerOwnSignInReady(offer) || slot == null || availability === true) return [];
      return [{ agent, slot, reason: availability || 'no_key', since: Math.max(since ?? 0, runner.credentialChoiceTimes?.[agent] ?? runner.createdAt) }];
    });
    if (fallbackNotices.length > 0) runner.fallbackNotices = fallbackNotices;
    if (failures.length > 0) runner.storedKeyFailures = failures;
    const usable = Object.fromEntries(states.map(([{ id: agent }, state]) => [agent, state.availability === true || (choices?.[agent] === 'stored-first' && state.probeDue)]));
    if (runner.readiness.state !== 'ready' || runner.offers.some(offer => runnerAgentLoginReady(offer, choices, usable))) continue;
    const first = failures[0];
    const code = isStoredKeyFailure(first?.failure) ? first.failure : 'credential_unavailable';
    runner.readiness = { state: 'unknown', code, reason: first === undefined ? QUEUE_REASON_WORDS[code]
      : storedKeyFailureWords(first.failure, first.slot), observedAt: now };
    runner.display = runnerDisplay(runner);
  }
}

/**
 * Each runner's standing for each kind of agent work, from the evaluator the claim uses, with the readiness it decides,
 * judged by the stored keys' real usability for every reader. Who pays, and each runner's stored-key failures, are set
 * only where the selection may tell sign-in.
 */
export async function applyFleetStanding(env: ServerEnv, fleet: readonly WorkerFleetRow[], now: number, selection = fleetSelectionContext(env, false, now)): Promise<void> {
  if (selection.includeSignIn) await applyFleetSignInAvailability(fleet, now, selection.keyState);
  const judged = selection.includeSignIn ? selection : fleetSelectionContext(env, true, now);
  const [settings, lists] = await Promise.all([claimSettings(env), judged.lists()]);
  await applyAgentStandings(fleet, settings, judged.login, lists, selection.includeSignIn, now);
}

const runnersOf = (fleet: readonly WorkerFleetRow[]) => fleet.flatMap(row => row.runnerDetails === undefined ? [] : [row.runnerDetails]);

/** Every active runner as a member reads it, with the runs of the admitted Projects. The queue and the stored sign-ins are the server's, so neither is read. */
export async function readRunners(env: ServerEnv, admitted: AdmittedProjects, now: number) {
  // Judged as the administrator's read is, so a member reads the same standing; sign-in detail is removed after.
  const selection = fleetSelectionContext(env, true, now, true);
  const fleet = await readWorkerFleet(env.db, admitted, now, true, true);
  await applyFleetStanding(env, fleet, now, selection);
  return { observedAt: now, runners: runnersOf(fleet).map(memberRunner) };
}

/** The same for an administrator: one fleet read supplies every active runner with its last runs, its sign-ins and the server's queue readiness. */
export async function readFleetProjection(env: ServerEnv, admitted: AdmittedProjects, now: number) {
  const selection = fleetSelectionContext(env, true, now);
  const fleet = await readWorkerFleet(env.db, admitted, now, selection.includeSignIn, true);
  const storedCredentials = Object.fromEntries(await Promise.all(Object.keys(HARNESS_CREDENTIALS)
    .map(async agent => [agent, await selection.available(agent) === true] as const)));
  await applyFleetStanding(env, fleet, now, selection);
  const queue = await queueProjection(env, fleet, now, selection);
  return { observedAt: now, fleet, queue, storedCredentials, runners: runnersOf(fleet) };
}

/** Runner availability owner seam shared by the fleet and task waiting readers. */
export function fleetAvailability(env: ServerEnv, admitted: AdmittedProjects, now: number, includeSignIn: boolean): Promise<WorkerFleetRow[]> {
  return readWorkerFleet(env.db, admitted, now, includeSignIn);
}
