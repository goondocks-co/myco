import { capabilitiesRequiredBy } from '@goondocks/myco-shared/repository';
import type { AdmittedProjects } from '../../read/scope.js';
import { offersAgentInstalled, runnerOwnSignInReady, type FleetQueue, type QueueReason } from '@goondocks/myco-shared/runner-fleet';
import { agentSignedOut, credentialHoldReason, credentialHoldSlot, holdAgent } from '@goondocks/myco-shared/run-holds';
import type { ServerEnv } from '../../core/adapters.js';
import { availableRunners, readWorkerFleet, rowReport, type WorkerFleetRow } from '../../core/worker-contacts.js';
import { availableLogin, CLAIM_SETTING_LEAVES, pinnedRetiredHold, previewSelection } from '../../core/worker-selection.js';
import { sealedLoginUsable } from '../../core/secrets.js';
import { emit, classify } from '../../telemetry.js';
import { previewDispatchLoad, previewDispatchLoads, type PreviewRunKey } from './preview.js';
import { read, readSet } from '../index.js';
import { once } from '../../core/once.js';
import { queuedWorkExists } from './queue.js';
import { admissionReady } from './live.js';
import { dispatchLimits, heldBy, LIMIT_LEAVES, type DispatchLimits, type DispatchLoad } from '../../core/limits.js';
import { applyAgentStandings, automaticWork, memberRunner } from '../../core/agents/standing.js';
import { titlesNeedAgent } from '../../core/completion/quick-jobs-route.js';
import { settingTexts } from '../../core/settings.js';
import { readJudged } from '../../core/fleet-execution.js';

/**
 * What one request judges the fleet by, each read once and only when asked for: the lists, each runner's models, the
 * settings, the limits and whether each login can be used.
 * `includeSignIn` says whether its reader may be told of logins; it never changes the answer itself.
 */
export function fleetSelectionContext(env: ServerEnv, includeSignIn = false, now = Date.now()) {
  // Only an administrator's read opens a sealed value; any other goes by its record.
  const login = availableLogin(includeSignIn ? sealedLoginUsable(env.db, env.wrappingKey) : undefined);
  const settings = once(() => settingTexts(env.db, [...CLAIM_SETTING_LEAVES, ...Object.values(LIMIT_LEAVES)]));
  return { includeSignIn, login, judged: once(() => readJudged(env, now)), settings, limits: async () => dispatchLimits(env, await settings()) };
}
export type FleetSelection = ReturnType<typeof fleetSelectionContext>;

/** What the runners that could take work now would run a task under, by the claim's own rules. */
export async function previewFleet(env: ServerEnv, task: string, fleet: readonly WorkerFleetRow[], settings: ReadonlyMap<string, string>, includeBusy = false,
  selection = fleetSelectionContext(env)) {
  const judged = await selection.judged();
  return previewSelection(task, availableRunners(fleet, includeBusy).map(row => rowReport(row, judged)), settings, selection.login);
}

/** The current wait for this exact task, using the same fleet and admission facts as the queue. */
export async function fleetTaskReason(env: ServerEnv, task: string, fleet: readonly WorkerFleetRow[], now: number,
  settings: ReadonlyMap<string, string>, limits: DispatchLimits, exclude?: PreviewRunKey, selection = fleetSelectionContext(env)): Promise<QueueReason> {
  const load = await previewDispatchLoad(env.db, task, now, limits.task_runs_per_hour, exclude);
  return (await fleetReasonFromLoad(env, task, fleet, settings, limits, load, selection)).reason;
}

async function fleetReasonFromLoad(env: ServerEnv, task: string, fleet: readonly WorkerFleetRow[], settings: ReadonlyMap<string, string>,
  limits: DispatchLimits, load: DispatchLoad, selection: ReturnType<typeof fleetSelectionContext>): Promise<Omit<FleetQueue['reasons'][number], 'count'>> {
  const retiredHold = pinnedRetiredHold(task, settings);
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
  const noneSignedIn = availableRunners(fleet, true).every(row => !row.offers?.some(offer => offersAgentInstalled(offer, offer.id) && runnerOwnSignInReady(offer)));
  if (agentHold?.startsWith(agentSignedOut('')) && noneSignedIn) return { reason: 'not_signed_in' };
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
      : code === 'incompatible' ? 'server_behind'
      : code === 'registration' ? 'registration' : row.offers !== null && !row.offers.some(offer => offer.authenticated) ? 'not_signed_in' : null;
    // A runner ahead of its server is never let claim, so what it offers may be unknown.
    if (blocked !== null && (await potential(row) || (blocked === 'server_behind' && row.offers === null) || (blocked === 'not_signed_in' && row.offers?.length === 0 && row.capabilities !== null
      && capabilitiesRequiredBy(task).every(capability => row.capabilities!.includes(capability))))) {
      reason = blocked;
      break;
    }
    if (row.offers === null || row.capabilities === null || code === 'unknown') reason = 'unavailable';
    else if (reason === 'no_runner') reason = 'model_profile';
  }
  return { reason };
}

type FleetExecution = Awaited<ReturnType<typeof previewFleet>>['executions'][number];

/** The current wait of each task it is asked for. */
export type FleetWaiter = (tasks: readonly (string | null)[]) => Promise<Map<string | null, { reason: QueueReason; observedAt: number }>>;

/**
 * The current wait for each task, and what each runner's claim would run one under, busy runners included, by the same
 * rule the queue and the claim decide by. One answer reads the fleet, the settings and the limits once, and judges each task
 * once, however often it asks. A fleet already read for this answer is passed as `fleet`. A read that fails answers
 * every task asked for `unavailable` and names no runner, never a guess.
 */
export function fleetReader(env: ServerEnv, now: number, selection: FleetSelection, fleet?: readonly WorkerFleetRow[]): { waits: FleetWaiter; takers: (task: string) => Promise<ReadonlyMap<string, FleetExecution>> } {
  const facts = once(() => Promise.all([fleet ?? fleetAvailability(env, { kind: 'unrestricted' }, now), selection.settings(), selection.limits()]));
  const judged = new Map<string | null, QueueReason>([[null, 'unavailable']]);
  const takers = async (task: string): Promise<ReadonlyMap<string, FleetExecution>> => {
    try {
      const [rows, settings] = await facts();
      return new Map((await previewFleet(env, task, rows, settings, true, selection)).executions.flatMap(execution => execution.credentialIds.map(id => [id, execution] as const)));
    } catch (error) {
      emit({ kind: 'fleet_read_failed', errorClass: classify(error) });
      return new Map();
    }
  };
  const waits: FleetWaiter = async tasks => {
    const asked = [...new Set(tasks)];
    try {
      for (const task of asked) {
        if (task === null || judged.has(task)) continue;
        const [rows, settings, limits] = await facts();
        judged.set(task, await fleetTaskReason(env, task, rows, now, settings, limits, undefined, selection));
      }
      return new Map(asked.map(task => [task, { reason: judged.get(task)!, observedAt: now }]));
    } catch (error) {
      emit({ kind: 'fleet_read_failed', errorClass: classify(error) });
      return new Map(asked.map(task => [task, { reason: 'unavailable', observedAt: now }]));
    }
  };
  return { waits, takers };
}

/** The current wait for each task named, for an answer that asks once. */
export const fleetWaits = (env: ServerEnv, tasks: readonly (string | null)[], now: number, includeSignIn: boolean) => fleetReader(env, now, fleetSelectionContext(env, includeSignIn, now)).waits(tasks);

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
    readSet(env.db, queuedHeads.bind()), selection.settings(), selection.limits(),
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

/** Each runner's standing for each kind of agent work, from the evaluator the claim uses, with the readiness it decides. Who pays is set only where the selection may tell it. */
export async function applyFleetStanding(env: ServerEnv, fleet: readonly WorkerFleetRow[], now: number, selection = fleetSelectionContext(env, false, now)): Promise<void> {
  const [settings, judged, titles] = await Promise.all([selection.settings(), selection.judged(), titlesNeedAgent(env.db, env.platform.name)]);
  await applyAgentStandings(fleet, automaticWork(titles), settings, selection.login, judged, selection.includeSignIn);
}

const runnersOf = (fleet: readonly WorkerFleetRow[]) => fleet.flatMap(row => row.runnerDetails === undefined ? [] : [row.runnerDetails]);

/** Every active runner as a member reads it, with the runs of the admitted Projects. The queue is the server's, so it is not read. */
export async function readRunners(env: ServerEnv, admitted: AdmittedProjects, now: number) {
  const selection = fleetSelectionContext(env, false, now);
  const fleet = await readWorkerFleet(env.db, admitted, now, true);
  await applyFleetStanding(env, fleet, now, selection);
  return { observedAt: now, runners: runnersOf(fleet).map(memberRunner) };
}

/** The same for an administrator: one fleet read supplies every active runner with its last runs, who does its work and the server's queue readiness. */
export async function readFleetProjection(env: ServerEnv, admitted: AdmittedProjects, now: number) {
  const selection = fleetSelectionContext(env, true, now);
  const fleet = await readWorkerFleet(env.db, admitted, now, true);
  await applyFleetStanding(env, fleet, now, selection);
  const queue = await queueProjection(env, fleet, now, selection);
  return { observedAt: now, fleet, queue, runners: runnersOf(fleet) };
}

/** Runner availability owner seam shared by the fleet and task waiting readers. */
export function fleetAvailability(env: ServerEnv, admitted: AdmittedProjects, now: number): Promise<WorkerFleetRow[]> {
  return readWorkerFleet(env.db, admitted, now);
}
