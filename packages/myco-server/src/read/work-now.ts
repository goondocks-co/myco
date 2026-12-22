import { isStoredKeyFailure } from '@goondocks/myco-shared/run-diagnostic';
import { queuedWorkExists } from '../db/runs/queue.js';
import { admissionReady } from '../db/runs/live.js';
import { todayProjects, todayRunning, todayQueued, type ProjectCursor } from '../db/runs/now.js';
import type { AdmittedProjects } from './scope.js';
import { failureReasons, unresolvedFailures, NOW_WATCHED_TASKS } from '../db/runs/outcomes.js';
import { unclaimedDue } from '../db/runs/unclaimed.js';
import { readPulledWaiting } from './pulled-waiting.js';
import { currentPulledBudgetHold } from '../db/runs/pulled-budget-hold.js';
import { pulledStages } from '../core/pulled-stages.js';
import { todaySchedules, curationDispositions } from '../db/learning/curation-now.js';
import { todayMarks, type ChangeMarks } from '../db/meta/marks.js';
import { serverUpdateChanges } from '../db/server-updates/requests.js';
import { SERVER_RELEASE } from '../core/server-release.js';
/** Current work, waits and unresolved failures, with exact live totals and explicit page coverage. */
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import { heldRun, QUEUE_REASON_WORDS, runnerFallbackWords, runnerFallbackReasonWords, storedKeyFailureTitle, storedKeyFailureWords } from '@goondocks/myco-shared/runner-fleet';
import { HELD_BY_WORDS, holdSentence, visibleRunHolder } from '@goondocks/myco-shared/run-holds';
import { stepWords } from '@goondocks/myco-shared/step-words';
import { callWords } from '@goondocks/myco-shared/call-words';
import type { StepKind } from '@goondocks/myco-shared/worker-steps';
import type { Marks } from '@goondocks/myco-shared/live-marks';
import type { RelationalStore, ServerEnv } from '../core/adapters.js';
import { CURATION_TASK, EXTRACTION_TASK, TASK_WORDS } from '../core/task-catalogue.js';
import { CARD_TASK } from '@goondocks/myco-shared/turn-card';
import type { WorkerFleetRow } from '../core/worker-contacts.js';
import {
  fleetAvailability,
  applyFleetSignInAvailability,
  fleetSelectionContext,
  fleetWaits,
} from '../db/runs/fleet.js';
import { learningStatusLine, readLearningStatus } from '../core/learning-sessions.js';
import { readTaskBudgetHolds as readBudgetHolds } from '../db/runs/queue.js';
import { BUDGET_WINDOW_MS } from '../core/budget-policy.js';
import { enabledCapabilities, type ProjectCapability } from '../core/settings.js';
import { capabilityOf } from '../core/worker-selection.js';
import { scheduleFor, scheduleLeaves, type ScheduleLeaves } from '../core/schedule-rules.js';
import { decideTask, LATER_WAKE_SKIPS, readScheduleFacts, type ScheduleSkip } from '../core/schedule-decision.js';
import { repositoryWorkerAvailable } from '../core/fleet-execution.js';
import { repositoryFailureStreaks } from '../db/runs/repository-failures.js';
import { projectsLastActivity } from '../db/sessions/statistics.js';
import { TASK_SCHEDULE } from '../core/jobs.js';
import { ADVANCING_STAGES, type RecoveryProducerStatus } from '../core/recovery-producer.js';
import { within } from '../core/recovery-inventory.js';
import { OUTCOME_LOOKBACK_MS } from '../core/attention-state.js';
import { viewerScope, type ViewerRole } from '../core/viewer-scope.js';

/** How long a producer is given to say whether a backup is copying the database. */
const BACKUP_STATUS_MS = 2_000;

/** An open curation group that failed and will be tried again, in its Project. */
interface FailingGroup { projectId: string; group: Record<string, unknown> }

/** A curation group's decisions that settle it: a failure of the run that worked on it no longer needs anyone. */
const SETTLED_DECISIONS: readonly string[] = ['keep', 'resolved', 'changed'];

type WorkNowSection = 'running' | 'waiting' | 'needsYou';

/** A run running now, with the latest thing it did. */
interface NowRunning {
  runId: string;
  projectId: string;
  task: string;
  /** The task in the reader's words. */
  what: string;
  /** The runner holding it, by its own name; null where none is named. */
  machine: string | null;
  /** The runner holding it, by id, and when that runner last checked in; null for a run no runner holds. */
  runnerId: string | null;
  heardAt: number | null;
  harness: string | null;
  model: string | null;
  startedAt: number | null;
  /** Its latest step or call to Myco, in the reader's words; null before it has done anything Myco saw. */
  step: { words: string; at: number } | null;
}

/** Work that waits, and the server's reason. */
interface NowWaiting {
  key: string;
  /** The Project it waits in, or null for what waits Deployment-wide. */
  projectId: string | null;
  what: string;
  /** How many queued runs or due items it stands for, where it is a count. */
  count: number | null;
  why: string;
  /** When it began to wait, where known. */
  since: number | null;
  /** When it is next due, where a schedule says. */
  nextAt: number | null;
}

/** A failure or a stuck item, with the server's own reason and the run to open. */
interface NowNeed {
  information?: true;
  key: string;
  projectId: string | null;
  what: string;
  why: string;
  at: number;
  /** The run its reason comes from; null where none does. */
  runId: string | null;
  /** When Myco tries again by itself, where it will. */
  retryAt: number | null;
}

interface WorkNowAnswer {
  observedAt: number;
  scope: 'project' | 'deployment';
  /** What the viewer reads with, as `/auth/me` says it; absent when it could not be read. */
  viewerScope?: string;
  /** The release answering, so an open page reads again once another one serves it. */
  release: string;
  running: NowRunning[];
  waiting: NowWaiting[];
  needsYou: NowNeed[];
  /**
   * What moved between answers: `runs` changes when a run starts, finishes, queues or fails; `sessions` when
   * any session receives capture or closes unlearned; `knowledge` when a spore is written, edited, retired or deleted
   * (the per-Project spore revision the spore triggers keep) or a plan changes; `recovery` when a backup attempt starts,
   * advances or settles, `attention` when a notice of the server's appears or clears and `updates` when a server update is
   * asked for, moves or ends, a release is seen, the channel or automatic switch changes, or the operator's last contact is ten minutes on, all told to an administrator
   * alone; `fleet` when a runner comes, goes, pauses, takes a run or reports another release, and for an administrator
   * when any machine does. A member's move only for the Projects they may see.
   * The dashboard re-reads a page's other reads only when the mark they follow moves.
   */
  marks: Marks;
  /**
   * How many Projects this answer read per-Project work for, of how many it covers. A Deployment-wide answer reads
   * Projects with live work or unresolved failures first, then by capture activity up to `NOW_PROJECTS_MAX`; when
   * `read` is below `total` the page says so and offers each Project's own page.
   */
  projects: { read: number; total: number; hasMore: boolean; cursor: ProjectCursor | null };
  runningTotal: number;
  runningHasMore: boolean;
  unavailable: WorkNowSection[];
}

/** The one Project a page of Today covers, or null where it covers every Project its reader may see; never another set. */
function oneProject(admitted: AdmittedProjects): string | null {
  if (admitted.kind !== 'named') return null;
  if (admitted.projectIds.length !== 1) throw new Error('Work now covers one Project or every Project');
  return admitted.projectIds[0]!;
}

const taskName = (task: string | null): string => (task !== null && task in TASK_WORDS ? TASK_WORDS[task as keyof typeof TASK_WORDS].name : task ?? 'A task');
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const str = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The latest thing a run did that Myco saw: its worker's latest step, or its latest call to Myco, whichever is later. */
function latestStep(step: Record<string, unknown> | null, call: Record<string, unknown> | null, harness: string | null): NowRunning['step'] {
  const fromStep = step === null ? null : (() => {
    const words = stepWords({ kind: String(step.kind) as StepKind, tool: String(step.tool), target: str(step.target) }, harness);
    return { words: words.target === null ? words.lead : `${words.lead} ${words.target}`, at: Number(step.started_at) };
  })();
  const fromCall = call === null ? null : (() => {
    const op = str(call.op);
    return { words: callWords(String(call.tool_name), op), at: Number(call.recorded_at) };
  })();
  if (fromStep === null) return fromCall;
  if (fromCall === null) return fromStep;
  return fromCall.at > fromStep.at ? fromCall : fromStep;
}

async function readRunning(db: RelationalStore, admitted: AdmittedProjects) {
  const data = await todayRunning(db, admitted);
  const rows = data.rows.map((row): NowRunning => {
    const harness = str(row.harness) ?? str(row.attempt_harness);
    return {
      runId: String(row.id), projectId: String(row.project_id), task: String(row.task ?? ''), what: taskName(str(row.task)),
      machine: str(row.runner), runnerId: str(row.runner_id), heardAt: num(row.heard_at), harness, model: str(row.model) ?? str(row.attempt_model), startedAt: num(row.started_at),
      step: latestStep(row.step === null ? null : { kind: row.step_kind, tool: row.step_tool, target: row.step_target, started_at: row.step_at },
        row.call === null ? null : { tool_name: row.call_tool, op: row.call_op, recorded_at: row.call_at }, harness),
    };
  });
  return { rows, total: data.total, hasMore: data.hasMore };
}

/** Queued runs grouped by Project and task, each with its stored holder's sentence or the fleet's current wait. */
async function readQueued(env: ServerEnv, admitted: AdmittedProjects, fleet: readonly WorkerFleetRow[], now: number, includeSignIn: boolean): Promise<NowWaiting[]> {
  if (!(await admissionReady(env.db))) return (await queuedWorkExists(env.db, admitted)) ? [{ key: 'queued:building', projectId: oneProject(admitted),
    what: 'Queued work', count: null, why: QUEUE_REASON_WORDS.queue_building, since: null, nextAt: null }] : [];
  const results = await todayQueued(env.db, admitted);
  const groups = new Map<string, { projectId: string; task: string | null; held: string | null; count: number; since: number | null }>();
  for (const row of results) {
    const held = visibleRunHolder(str(row.held_by), includeSignIn);
    const key = `${String(row.project_id)}\u0000${String(row.task)}\u0000${held ?? ''}`;
    const group = groups.get(key) ?? { projectId: String(row.project_id), task: str(row.task), held, count: 0, since: null };
    group.count += Number(row.count);
    const at = num(row.since);
    if (at !== null) group.since = group.since === null ? at : Math.min(group.since, at);
    groups.set(key, group);
  }
  const waits = await fleetWaits(env, [...groups.values()].filter((g) => holdSentence(g.held) === null).map((g) => g.task), now, includeSignIn, fleet);
  return [...groups.entries()].map(([key, group]) => ({
    key: `queued:${key}`, projectId: group.projectId, what: taskName(group.task), count: group.count,
    why: holdSentence(group.held) ?? QUEUE_REASON_WORDS[waits.get(group.task)?.reason ?? 'unavailable'],
    since: group.since, nextAt: null,
  }));
}

/** Why the scheduler leaves a code map unstarted, by its own skip; `own` keeps a standing reason to the Project's page. A skip not named here lists nothing. */
function mapHold(skip: ScheduleSkip, every: string, leaves: Pick<ScheduleLeaves, 'activeWindowDays' | 'coldThresholdDays'>): { why: string; own: boolean } | null {
  switch (skip) {
    case 'precondition': return { own: true, why: `${every}, and only after new session material arrives. None has arrived since the last refresh.` };
    case 'quiet': case 'cold': return { own: true, why: `${every}, and only in a project that is in use. No session has arrived here for more than ${plural(skip === 'quiet' ? leaves.activeWindowDays : leaves.coldThresholdDays, 'day')}.` };
    case 'repository_missing': return { own: false, why: 'It needs this project’s repository. Connect one under Settings › Repositories.' };
    case 'repository_unavailable': return { own: false, why: 'It needs GitHub access, which this server has not been given yet.' };
    case 'repository_backoff': return { own: false, why: 'Its repository could not be read. It tries again at the time shown.' };
    case 'worker_unavailable': return { own: false, why: QUEUE_REASON_WORDS.no_runner };
    case 'already_running':
    case 'capability_off':
    case 'disabled':
    case 'input_unchanged':
    case 'max_runs_per_day':
    case 'not_in_state':
    case 'not_yet':
    case 'refused':
    case 'reserved_runs_per_day':
    case 'uninstructed': return null;
  }
}

/** Per-Project schedules: an open curation group not yet running, and the code map's next refresh. */
async function readScheduled(env: ServerEnv, projects: readonly string[], onePage: boolean, live: ReadonlySet<string>, now: number): Promise<{ waiting: NowWaiting[]; failingGroups: FailingGroup[] }> {
  const failingGroups: FailingGroup[] = [];
  if (projects.length === 0) return { waiting: [], failingGroups };
  const mapCapability = capabilityOf(MAP_TASK);
  const capabilities: ProjectCapability[] = ['spore_curation', ...(mapCapability === null ? [] : [mapCapability])];
  const [enabled, leaves] = await Promise.all([enabledCapabilities(env.db, capabilities, projects), scheduleLeaves(env)]);
  const has = new Set(enabled.map((row) => `${row.projectId}\u0000${row.capability}`));
  const curating = projects.filter((projectId) => has.has(`${projectId}\u0000spore_curation`));
  const mapping = leaves.enabled && leaves.mapRefresh.enabled ? projects.filter((projectId) => mapCapability === null || has.has(`${projectId}\u0000${mapCapability}`)) : [];
  const answers = await todaySchedules(env.db, curating, mapping, now);
  const waiting: NowWaiting[] = [];
  curating.forEach((projectId, i) => {
    const next = (answers[i * 3]![0] as Record<string, unknown> | undefined) ?? null;
    for (const group of answers[i * 3 + 1]! as Record<string, unknown>[]) failingGroups.push({ projectId, group });
    const day = answers[i * 3 + 2]![0] as Record<string, unknown>;
    if (next === null || live.has(`${projectId}\u0000${CURATION_TASK}`)) return;
    const started = Number(day.started);
    const limit = Number(day.limit_value);
    const dueAt = Number(next.due_at);
    const oldest = num(day.oldest);
    const why = started >= limit
      ? `Paused: ${started} of ${limit} new curation groups started in the last 24 hours. The next starts as the earliest leaves that window; a group that failed retries meanwhile.`
      : dueAt > now ? 'Its next group of overlapping spores comes due at the time shown.'
        : 'A group of overlapping spores is due; it starts when the server next checks, inside the daily budget.';
    waiting.push({ key: `curation:${projectId}`, projectId, what: 'Curation', count: null, why, since: null,
      nextAt: started >= limit && oldest !== null ? oldest + BUDGET_WINDOW_MS : dueAt > now ? dueAt : null });
  });
  const mapSchedule = scheduleFor(MAP_TASK, TASK_SCHEDULE[MAP_TASK]!, leaves.overrides);
  const intervalMs = leaves.mapRefresh.intervalSeconds * 1000;
  const every = `It refreshes every ${plural(Math.max(1, Math.round(intervalMs / 3_600_000)), 'hour')}`;
  const due = mapping.filter((projectId) => !live.has(`${projectId}\u0000${MAP_TASK}`));
  if (due.length === 0) return { waiting, failingGroups };
  // Each map is decided by the scheduler's own rule, so a row never promises a start the scheduler will not make. A
  // Project out of use is decided before anything is read for it.
  const activity = await projectsLastActivity(env.db, due);
  let runner: Promise<boolean> | undefined;
  const decide = (projectId: string, passOver?: ReadonlySet<ScheduleSkip>): Promise<ScheduleSkip | null> => decideTask(env, projectId, activity.get(projectId) ?? null, MAP_TASK,
    mapSchedule, mapSchedule.runIn[0]!, leaves, now, undefined, () => runner ??= repositoryWorkerAvailable(env, MAP_TASK, now), passOver);
  const rows = await Promise.all(due.map(async (projectId): Promise<NowWaiting | null> => {
    const last = num((answers[curating.length * 3 + mapping.indexOf(projectId)]![0] as Record<string, unknown> | undefined)?.at);
    const row = (why: string, nextAt: number | null): NowWaiting => ({ key: `map:${projectId}`, projectId, what: 'Code map', count: null, since: last, nextAt, why });
    // The waits a later wake clears are passed over first, so what stands behind them is said while the interval runs.
    const skip = await decide(projectId, LATER_WAKE_SKIPS);
    if (skip !== null) {
      const hold = mapHold(skip, every, leaves);
      // A standing reason waits on nothing anyone can act on; only the Project's own page says it.
      return hold === null || (hold.own && !onePage) ? null : row(hold.why, skip !== 'repository_backoff' ? null
        : (await repositoryFailureStreaks(env.db, projectId)).find((failure) => failure.backoff)?.retryAt ?? null);
    }
    const dueAt = last === null ? now : last + intervalMs;
    const waits = `${every}. New session material has arrived since the last refresh.`;
    if (dueAt > now) return row(waits, dueAt);
    const wake = await decide(projectId);
    if (wake === null) return row('Due now. It starts when the server next checks.', null);
    return row(wake === 'max_runs_per_day' ? `It has started ${plural(mapSchedule.maxRunsPerDay ?? 0, 'time')} in the last 24 hours, the most it starts in a day.` : waits, null);
  }));
  waiting.push(...rows.filter((item) => item !== null));
  return { waiting, failingGroups };
}

/** Deployment-wide holds, an administrator's alone to read: the rolling budget spent, learning's backlog, and a backup that holds the database. */
async function readHolds(env: ServerEnv, projectId: string | null, fleet: readonly WorkerFleetRow[], live: ReadonlySet<string>, now: number,
  recovery: RecoveryProducerStatus | null): Promise<NowWaiting[]> {
  const waiting: NowWaiting[] = [];
  const holds = await readBudgetHolds(env.db);
  const pulledHold = await currentPulledBudgetHold(env.db, { levels: pulledStages().map(stage => stage.level), now });
  const held = holds.heldHeads ?? [];
  const tooSmall = held.find((head) => head.reason === 'budget_too_small')
    ?? (pulledHold !== null && pulledHold.requiredUsd > holds.dailyUsd ? pulledHold : undefined);
  if (held.length > 0 || pulledHold !== null) {
    waiting.push({ key: 'budget', projectId: null, what: 'Automatic work', count: null, since: pulledHold?.at ?? null, nextAt: null,
      why: tooSmall !== undefined && tooSmall.requiredUsd !== null
        ? `The next ${taskName(tooSmall.task).toLowerCase()} run needs about $${tooSmall.requiredUsd.toFixed(2)}, more than the whole daily budget of $${holds.dailyUsd.toFixed(2)}. Raise the daily budget in Settings.`
        : 'Paused: the rolling 24-hour budget has no room for the next automatic run. It resumes as earlier spending leaves the window.' });
  }
  const learning = await readLearningStatus(env.db, now, projectId === null ? undefined : { projectId });
  const learningLive = [...live].some((key) => key.endsWith(`\u0000${EXTRACTION_TASK}`) || key.endsWith(`\u0000${CARD_TASK}`));
  if (!learningLive && (learning.dueSessions > 0 || learning.turnsAwaitingCards > 0)) {
    const task = learning.turnsAwaitingCards > 0 ? CARD_TASK : EXTRACTION_TASK;
    const waits = await fleetWaits(env, [task], now, true, fleet);
    const reason = [...waits.values()][0]?.reason;
    const line = learningStatusLine(learning, null, reason === 'not_signed_in' || reason === 'credential_unavailable' || isStoredKeyFailure(reason),
      held.some((head) => head.task === task));
    waiting.push({ key: 'learning', projectId, what: 'Learning from sessions', count: learning.dueSessions, why: line[0]!.toUpperCase() + line.slice(1), since: null, nextAt: null });
  }
  if (recovery !== null && (ADVANCING_STAGES as readonly string[]).includes(recovery.stage)) {
    waiting.push({ key: 'backup', projectId: null, what: 'Backup', count: null, since: recovery.startedAt, nextAt: null,
      why: 'A backup is copying the database. Work that reads it waits until the copy finishes.' });
  }
  return waiting;
}

/** How long due work may wait with no machine taking it before it needs someone. */
export const UNCLAIMED_WAIT_MS = 30 * 60_000;
const MINUTE_MS = 60_000;
/** A wait as a reader says it: minutes under two hours, else hours. */
const waitedWords = (ms: number): string => ms < 120 * MINUTE_MS ? plural(Math.floor(ms / MINUTE_MS), 'minute') : plural(Math.floor(ms / (60 * MINUTE_MS)), 'hour');

async function readNeeds(env: ServerEnv, projects: readonly string[], failingGroups: readonly FailingGroup[], fleet: readonly WorkerFleetRow[], now: number, includeSignIn: boolean): Promise<NowNeed[]> {
  const unclaimed = await unclaimedDue(env.db, projects, now - UNCLAIMED_WAIT_MS);
  const pulled = await readPulledWaiting(env, { projects, now, cutoff: now - UNCLAIMED_WAIT_MS });
  const pairs = projects.flatMap((projectId) => NOW_WATCHED_TASKS.map((task) => ({ projectId, task })));
  const failing = (await unresolvedFailures(env.db, pairs)).filter(failure =>
    failure.at >= now - OUTCOME_LOOKBACK_MS &&
    !(failure.task === CURATION_TASK && failingGroups.some(group => group.projectId === failure.projectId)));
  const curation = failing.filter((f) => f.task === CURATION_TASK);
  const dispositions = await curationDispositions(env.db, curation);
  const stopped = new Map<string, string>();
  curation.forEach((f, i) => {
    const group = dispositions[i]![0] as { decision?: unknown; reason?: unknown } | undefined;
    if (group?.decision === undefined || group.decision === null) return;
    if (SETTLED_DECISIONS.includes(String(group.decision))) failing.splice(failing.indexOf(f), 1);
    else stopped.set(f.runId, String(group.reason ?? ''));
  });
  const groups = failingGroups.filter(({ group }) => group.run_id !== null);
  const reasons = await failureReasons(env.db, [...failing, ...groups.map(({ projectId, group }) => ({ projectId, runId: String(group.run_id) }))], includeSignIn);
  const refusal = (raw: unknown): string | null => {
    if (typeof raw !== 'string') return null;
    try { const error = (JSON.parse(raw) as { error?: unknown }).error; return typeof error === 'string' && error.trim() !== '' ? error.trim() : null; } catch { return null; }
  };
  const reason = (projectId: string, runId: string) => reasons.get(`${projectId}\u0000${runId}`) ?? 'Myco didn’t record why.';
  const atLeast = (n: number, more = false) => (more ? `at least ${n} times` : n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`);
  return [
    ...failingGroups.map(({ projectId, group }): NowNeed => ({
      key: `curation-group:${projectId}:${String(group.cluster_key)}`, projectId,
      what: `A curation group failed ${atLeast(Number(group.failures))}`,
      why: refusal(group.write_refusal) ?? (group.run_id === null ? 'Myco didn’t record why.' : reason(projectId, String(group.run_id))),
      at: now, runId: str(group.run_id), retryAt: num(group.due_at),
    })),
    ...failing.map((f): NowNeed => ({
      key: `failed:${f.projectId}:${f.task}`, projectId: f.projectId,
      what: stopped.has(f.runId) ? 'Curation stopped on a group without a decision'
        : `${taskName(f.task)} failed ${f.failures === 1 ? 'on its latest run' : `${atLeast(f.failures, f.hasMore)} in a row`}`,
      why: stopped.get(f.runId) || reason(f.projectId, f.runId), at: f.at, runId: f.runId, retryAt: null,
    })),
    // Which runner can't sign in, or pays another way, is an administrator's to know.
    ...(includeSignIn ? fleet : []).flatMap((row): NowNeed[] => {
      const runner = row.runnerDetails;
      const code = runner?.readiness.code;
      if (runner === undefined || row.runner?.state !== 'enabled') return [];
      const fallback = (runner.fallbackNotices ?? []).map(({ agent, slot, reason, since }): NowNeed => ({
        key: `fallback:${runner.id}:${agent}`, projectId: null, what: `${runner.name}: ${runnerFallbackReasonWords(reason)}`,
        why: runnerFallbackWords(reason, slot), at: since, runId: null, retryAt: null,
        ...(reason === 'out_of_credit' ? { information: true } : {}),
      }));
      if (runner.storedKeyFailures?.length) return [...fallback, ...runner.storedKeyFailures.map(({ agent, slot, failure }) => ({
        key: `sign-in:${runner.id}:${agent}`, projectId: null, what: storedKeyFailureTitle(failure, slot),
        why: storedKeyFailureWords(failure, slot), at: runner.readiness.observedAt ?? now, runId: null, retryAt: null,
      }))];
      if (code !== 'not_signed_in' && code !== 'credential_unavailable') return fallback;
      return [...fallback, { key: `sign-in:${row.runner.id}`, projectId: null, what: `${row.runner.name} can’t sign in to a coding agent`,
        why: runner.readiness.reason, at: runner.readiness.observedAt ?? now, runId: null, retryAt: null }];
    }),
    ...unclaimed.map((due): NowNeed => ({
      key: `unclaimed:${due.project_id}:${due.task}`, projectId: due.project_id,
      what: `${taskName(due.task)} has waited ${waitedWords(now - due.since)} with no machine taking it`,
      why: `${due.runs === 1 ? 'One run is' : `${due.runs} runs are`} due. ${HELD_BY_WORDS.worker}`,
      at: due.since, runId: due.run_id, retryAt: null,
    })),
    ...pulled.map((due): NowNeed => ({
      key: `pulled:${due.projectId}:${due.task}`, projectId: due.projectId,
      what: `${due.task === CARD_TASK ? 'Summarize session turns' : taskName(due.task)} has waited ${waitedWords(now - due.since)} with no machine taking it`,
      why: 'Open Runners to check that a machine is available and signed in to a coding agent.',
      at: due.since, runId: null, retryAt: null,
    })),
  ];
}

/**
 * Every section, each read on its own so one that fails is named and the rest still answer. The sections cover the
 * admitted Projects; the runners serve every Project, so their runs and the change marks follow all the reader may see (`readable`).
 * What holds the whole server back, and a runner's sign-ins, are read for an administrator alone.
 */
export async function readWorkNow(env: ServerEnv, admitted: AdmittedProjects, readable: AdmittedProjects, now: number, admin: boolean, cursor: ProjectCursor | null = null,
  role: ViewerRole = admin ? 'admin' : 'member'): Promise<WorkNowAnswer> {
  const only = oneProject(admitted);
  const unavailable: WorkNowSection[] = [];
  const settle = async <T>(section: WorkNowSection, read: () => Promise<T>, fallback: T): Promise<T> => {
    try { return await read(); } catch { if (!unavailable.includes(section)) unavailable.push(section); return fallback; }
  };
  const producer = admin ? env.recovery : undefined;
  const unread = `unread:${now}`;
  const [fleet, marks, runningPage, recovery, updates] = await Promise.all([
    settle('waiting', async () => {
      const rows = await fleetAvailability(env, readable, now, admin);
      if (admin) await applyFleetSignInAvailability(rows, now, fleetSelectionContext(env, true, now).keyState);
      return rows;
    }, [] as WorkerFleetRow[]),
    todayMarks(env.db, readable).catch((): ChangeMarks => ({ runs: unread, sessions: unread, knowledge: unread, ...(admin ? { attention: unread } : {}) })),
    settle('running', () => readRunning(env.db, admitted), { rows: [] as NowRunning[], total: 0, hasMore: false }),
    producer === undefined ? null : settle('waiting', () => within(() => producer.status(), BACKUP_STATUS_MS, Date.now), null),
    admin ? serverUpdateChanges(env.db).catch(() => unread) : null,
  ]);
  const running = runningPage.rows;
  const queued = await settle('waiting', () => readQueued(env, admitted, fleet, now, admin), [] as NowWaiting[]);
  const live = new Set([...running.map((r) => `${r.projectId}\u0000${r.task}`), ...queued.map((q) => q.key.slice('queued:'.length).split('\u0000').slice(0, 2).join('\u0000'))]);
  const projects = await settle('needsYou', () => todayProjects(env.db, admitted, cursor), { read: [] as string[], total: 0, hasMore: false, cursor: null });
  const [scheduled, holds] = await Promise.all([
    settle('waiting', () => readScheduled(env, projects.read, only !== null, live, now), { waiting: [], failingGroups: [] as FailingGroup[] }),
    admin ? settle('waiting', () => readHolds(env, only, fleet, live, now, recovery), [] as NowWaiting[]) : [],
  ]);
  const needsYou = await settle('needsYou', () => readNeeds(env, projects.read, scheduled.failingGroups, fleet, now, admin), [] as NowNeed[]);
  const waiting = [...holds, ...queued, ...scheduled.waiting];
  return {
    observedAt: now, release: SERVER_RELEASE, scope: only === null ? 'deployment' : 'project', viewerScope: marks.projects && await viewerScope(role, marks.projects), running, waiting, needsYou, unavailable,
    projects: { read: projects.read.length, total: projects.total, hasMore: projects.hasMore, cursor: projects.cursor },
    runningTotal: runningPage.total, runningHasMore: runningPage.hasMore,
    marks: {
      runs: [marks.runs, ...running.map((r) => r.runId), ...waiting.map((w) => `${w.key}=${w.count ?? ''}`), ...needsYou.map((n) => n.key)].join('|'),
      sessions: marks.sessions,
      knowledge: marks.knowledge,
      ...(marks.attention === undefined ? {} : { attention: marks.attention }),
      ...(updates === null ? {} : { updates }),
      ...(admin ? { recovery: recovery === null ? '' : `${recovery.attempt ?? ''}:${recovery.stage}:${recovery.staged?.parts ?? ''}:${recovery.staged?.downloadedBytes ?? ''}` } : {}),
      fleet: [...(marks.machines === undefined ? [] : [marks.machines]),
        ...fleet.map((row) => `${row.runner?.id ?? row.credentialId}:${row.runnerDetails?.display ?? (row.recent ? 'recent' : 'quiet')}:${heldRun(row.busy)?.runId ?? ''}:${row.runnerDetails?.version ?? ''}`)].join('|'),
    },
  };
}
