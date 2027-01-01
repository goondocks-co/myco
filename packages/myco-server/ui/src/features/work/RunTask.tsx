import { dispatchRefusal, runStatus, type RunStatus } from '@goondocks/myco-shared/vocabulary';
import { QUEUE_REASON_WORDS } from '@goondocks/myco-shared/runner-fleet';
import { MAP_TASK } from '@goondocks/myco-shared/canopy';
import { Fragment, useRef, useState } from 'react';
import { Play } from 'lucide-react';
import { capabilityOffWords, queuedRunSentence } from '@goondocks/myco-shared/run-holds';
import { redactSecrets } from '@goondocks/myco-shared/redact-secrets';
import { ActionLink, ActionMenu, Button, Dialog, DialogContent, DialogFooter, ErrorState, LoadingState, Skeleton, Switch } from '../../design';
import { useTaskDescriptions, useTaskStartPreview } from '../../hooks/use-tasks';
import { useCapabilities } from '../../hooks/use-settings';
import { useProjects } from '../../hooks/use-projects';
import { useDispatchTask, useRunDetail, useLiveWork } from '../../hooks/use-work';
import { ApiError } from '../../lib/api';
import { harnessLabel } from '../../lib/harness';
import { PROJECT_SETTINGS_ANCHORS, PROJECT_SETTINGS_SUFFIX, projectPath, projectRepositoryPath, runPath } from '../../routes/nav';
import { ProjectPick } from '../../routes/scope';
import type { WorkOutcome } from '../today/wire';
import type { TaskStartPreview } from '../tasks/wire';
import { displayModel } from './ModelSummary';
import { useStarterNames } from './names';
import { JOB_SIZES } from '@goondocks/myco-shared/execution-profile';
import { TASK_WORDS, taskWords } from '@goondocks/myco-shared/task-words';
import { OnwardLink } from './OutcomeCard';
import type { DispatchAnswer } from './wire';
import { workBounds } from './window';
import {
  agentWords, allowanceWords, atWords, dailyLimitWords, executionWords, isCapabilityOff, isDailyLimit, isFreshNeedsAdmin, ranOn, readinessWords, skipWords, spendWords, waitWords,
} from './words';

const TASK_ORDER = Object.keys(TASK_WORDS);
/** Where a task sits in the menu: in the order the pages list tasks, any other after them. */
const wordsOrder = (task: string): number => TASK_ORDER.includes(task) ? TASK_ORDER.indexOf(task) : TASK_ORDER.length;

export interface RunTaskMenuProps {
  /** The project the page shows, or null across every project, where the confirmation asks which. */
  projectId: string | null;
  /** The week's work in this project, for each task's last update line. */
  week: readonly WorkOutcome[] | undefined;
  now: number;
  onPick: (task: string) => void;
}

/** "Run a task": every task the server says a person may start by hand, each saying what it does, when it last ran, or why it waits. */
export function RunTaskMenu({ projectId, week, now, onPick }: RunTaskMenuProps) {
  const capabilities = useCapabilities(projectId ?? '', { enabled: projectId !== null });
  const descriptions = useTaskDescriptions(projectId);
  const on = projectId === null ? undefined : capabilities.data?.capabilities;
  return (
    <ActionMenu
      label="Run a task"
      icon={<Play aria-hidden className="size-s4" />}
      items={(descriptions.data?.tasks ?? []).filter((task) => task.startable).sort((a, b) => wordsOrder(a.task) - wordsOrder(b.task)).map((task) => {
        const off = task.capability !== null && on !== undefined && on[task.capability] === false;
        const latest = week?.find((outcome) => outcome.task === task.task)?.latestAt ?? null;
        return {
          label: task.name,
          detail: off ? capabilityOffWords(task.capability!) : latest === null ? task.description : `Last ran ${atWords(latest, now)}`,
          onSelect: () => onPick(task.task),
        };
      })}
    />
  );
}

/** A task just started by hand, in the project it was started in. */
export interface StartedRun {
  task: string;
  projectId: string;
  answer: DispatchAnswer;
}

export interface RunTaskConfirmProps {
  /** The project the page shows, or null across every project, when the confirmation first asks which. */
  projectId: string | null;
  /** The task being confirmed, or null while none is. */
  task: string | null;
  onOpenChange: (open: boolean) => void;
  admin: boolean;
  now: number;
  onStarted: (started: StartedRun) => void;
}

/**
 * The confirmation every task started by hand passes through, wherever it is
 * started from: which project, when the page shows every one; what it will do
 * there; the agent and model it would run on, or what it would wait for; whether
 * there is anything for it to do; and what this week's runs of it spent. An
 * admin may start the code map fresh, the one task that can read everything
 * again; a member never sees that choice, and reads how often they may start it.
 */
export function RunTaskConfirm(props: RunTaskConfirmProps) {
  if (props.task === null) return null;
  return <Confirm key={`${props.task}/${props.projectId ?? ''}`} {...props} task={props.task} />;
}

function Confirm({ projectId, task, onOpenChange, admin, now, onStarted }: RunTaskConfirmProps & { task: string }) {
  const [chosen, setChosen] = useState<string | null>(projectId);
  const projects = useProjects();
  const projectName = chosen === null ? null : projects.data?.projects.find((project) => project.projectId === chosen)?.name ?? 'this project';
  const descriptions = useTaskDescriptions(chosen ?? projectId);
  const description = descriptions.data?.tasks.find((row) => row.task === task);
  const label = description?.name ?? taskWords(task).name;
  const runs = taskWords(task).run[1];
  const dispatch = useDispatchTask(chosen ?? '');
  const capabilities = useCapabilities(chosen ?? '', { enabled: chosen !== null });
  const preview = useTaskStartPreview(chosen, task);
  const week = useLiveWork({ projectId: chosen, ...workBounds('week', now) }, { enabled: chosen !== null });
  const [fresh, setFresh] = useState(false);
  // One ask at a time: set before the dispatch goes out, so a second click in the same tick sends nothing.
  const asking = useRef(false);
  const close = (open: boolean) => {
    if (dispatch.isPending) return;
    if (!open) { dispatch.reset(); setFresh(false); }
    onOpenChange(open);
  };
  const capability = description?.capability ?? preview.data?.capability?.name ?? null;
  const switchedOff = chosen !== null && capability !== null
    && (capabilities.data?.capabilities[capability] === false || preview.data?.capability?.on === false);
  // Nothing is started on a confirmation still reading what it would say.
  const reading = chosen !== null && (preview.isPending || week.isPending);
  const outcome = week.data?.summary?.find((candidate) => candidate.task === task);
  const spend = spendWords(outcome?.spend, runs, 'This week');
  const refusal = dispatch.error === null ? null : refusalOf(dispatch.error, task);
  const offCapability = refusal?.capability ?? (switchedOff ? capability! : null);
  const allowance = preview.data?.allowance ?? null;
  const spent = allowance?.spent === true;
  const where = projectName === null ? null : `in the ${projectName} project`;
  return (
    <Dialog open onOpenChange={close}>
      <DialogContent
        title={`${label}?`}
        description={description === undefined
          ? (where === null ? undefined : `${where.charAt(0).toUpperCase()}${where.slice(1)}.`)
          : where === null ? description.description : `${description.description.replace(/\.$/, '')} ${where}.`}
        hideClose
        data-run-task-confirm={task}
      >
        {projectId === null && (
          <div className="flex flex-col gap-s2" data-run-task-project="">
            <span className="t-small font-medium text-ink">Which project?</span>
            <ProjectPick value={chosen} onChange={(id) => { dispatch.reset(); setChosen(id); }} />
          </div>
        )}
        {descriptions.isError && <ErrorState error={descriptions.error} onRetry={() => void descriptions.refetch()} />}
        {descriptions.isPending && <LoadingState label="Loading task description" count={1} />}
        {descriptions.data !== undefined && description === undefined && <p role="alert" className="t-small text-bad">This task’s description is unavailable.</p>}
        {chosen === null ? (
          <p className="t-small text-muted">Choose the project to run it in.</p>
        ) : offCapability !== null ? (
          <p role="alert" className="flex flex-col gap-s1 t-small text-ink-2" data-capability-off="">
            <span className="font-medium text-bad">{capabilityOffWords(offCapability)}</span>
            {admin
              ? <ActionLink to={`${projectPath(chosen, PROJECT_SETTINGS_SUFFIX)}#${PROJECT_SETTINGS_ANCHORS.capabilities}`} >Turn it on in Project settings →</ActionLink>
              : <span>An admin can turn it on in the project’s settings.</span>}
          </p>
        ) : (
          <>
            <StartPreview preview={preview.data} pending={preview.isPending} failed={preview.isError} took={week.data === undefined ? null : spend.took} />
            {allowance !== null && (spent
              ? <p role="alert" className="t-small text-bad" data-allowance="spent">{dailyLimitWords(allowance)}</p>
              : <p className="t-small text-ink-2" data-allowance="">{allowanceWords(allowance)}</p>)}
            {week.isPending ? <Skeleton className="h-s8 w-full rounded-control" /> : (
              <p className="rounded-control border border-line bg-warn-bg px-s3 py-s2 t-small text-ink-2" data-spend="">
                <span className="font-medium text-ink">This spends model tokens.</span>{' '}
                {week.data === undefined
                  ? 'This week’s spend couldn’t be read.'
                  : spend.spend ?? `No ${runs} finished this week, so there’s no recent spend to go by.`}
              </p>
            )}
            {admin && task === MAP_TASK && (
              <div className="flex items-start justify-between gap-s4 t-small text-ink-2">
                <span className="flex flex-col gap-s1">
                  <span className="font-medium text-ink">Start fresh</span>
                  <span className="text-muted">Run it even if nothing has changed since the last run.</span>
                </span>
                <Switch checked={fresh} onCheckedChange={setFresh} aria-label="Start fresh" />
              </div>
            )}
            {refusal !== null && <p role="alert" className="flex flex-col gap-s1 t-small text-bad" data-refusal=""><span>{refusal.words}</span>{dispatch.error instanceof ApiError && dispatch.error.code === 'repository_missing' && (
              admin && chosen !== null
                ? <ActionLink to={projectRepositoryPath(chosen, true)}>Connect repository →</ActionLink>
                : <span> An admin can connect it in the project’s settings.</span>
            )}</p>}
          </>
        )}
        <DialogFooter busy={dispatch.isPending}>
          <Button variant="ghost" onClick={() => close(false)} disabled={dispatch.isPending}>{offCapability === null ? 'Cancel' : 'Close'}</Button>
          {offCapability === null && (
            <Button
              variant="primary"
              pending={dispatch.isPending}
              disabled={chosen === null || reading || spent || refusal?.final === true || description === undefined}
              onClick={() => {
                if (asking.current || chosen === null) return;
                asking.current = true;
                dispatch.mutate({ task, fresh: admin && fresh }, {
                  onSuccess: (answer) => { onStarted({ task, projectId: chosen, answer }); close(false); },
                  onSettled: () => { asking.current = false; },
                });
              }}
            >
              {label}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A machine as the confirmation names it in a sentence: its name to its owner, and to anyone else as its member's. */
function machineWords(worker: TaskStartPreview['executions'][number]['workers'][number], name: (id: string) => string | null): string {
  const machine = ranOn(worker, name)?.machine ?? 'a machine';
  return machine === 'Your machine' ? 'your machine' : machine;
}

/**
 * Where a run started now would go and whether it has anything to do, as the
 * server resolves them now. When the machines that checked in lately would run
 * it differently, each way is named with its machines: whichever asks first
 * takes it, so none is promised.
 */
function StartPreview({ preview, pending, failed, took }: { preview: TaskStartPreview | undefined; pending: boolean; failed: boolean; took: string | null }) {
  const name = useStarterNames();
  if (preview === undefined) {
    if (pending) return <Skeleton className="h-s8 w-full rounded-control" />;
    return <p className="t-small text-muted" data-run-on="">{failed ? 'Couldn’t read which agent would run it.' : ''}</p>;
  }
  const readiness = preview.readiness === null ? null : readinessWords(preview.readiness);
  const { executions } = preview;
  const model = (execution: TaskStartPreview['executions'][number], tier: boolean) => (
    <span className="font-medium text-ink" data-run-model="">{(tier ? executionWords : agentWords)(execution, harnessLabel, displayModel)}</span>
  );
  return (
    <div className="flex flex-col gap-s2 t-small text-ink-2">
      {preview.fleetWait !== undefined && preview.fleetWait.reason !== 'ready' ? (
        <p className="rounded-control border border-line bg-warn-bg px-s3 py-s2" data-run-on="" data-run-held={preview.fleetWait.reason}>
          {QUEUE_REASON_WORDS[preview.fleetWait.reason]} Starting now queues this run.{took === null ? '' : ` ${took}`}
        </p>
      ) : executions.length === 1 ? (
        <p data-run-on="">It will run on {model(executions[0]!, true)}.{took === null ? '' : ` ${took}`}</p>
      ) : executions.length > 1 ? (
        <p data-run-on="" data-run-choice="">
          As a {JOB_SIZES[executions[0]!.tier] ?? executions[0]!.tier} job, it will run on whichever machine is free first:{' '}
          {executions.map((execution, index) => (
            <Fragment key={`${execution.harness}/${execution.model}/${execution.effort ?? ''}/${execution.tier}`}>
              {index > 0 && (index === executions.length - 1 ? ', or ' : ', ')}
              {model(execution, false)} on {execution.workers.map((worker) => machineWords(worker, name)).join(' or ')}
            </Fragment>
          ))}.{took === null ? '' : ` ${took}`}
        </p>
      ) : (
        <p className="rounded-control border border-line bg-warn-bg px-s3 py-s2" data-run-on="" data-run-held={preview.heldBy ?? ''}>
          {preview.fleetWait === undefined ? waitWords(preview.heldBy ?? 'worker', preview.workers) : QUEUE_REASON_WORDS[preview.fleetWait.reason]}{took === null ? '' : ` ${took}`}
        </p>
      )}
      {readiness !== null && <p data-readiness={preview.readiness!.met ? 'met' : 'unmet'}>{readiness}</p>}
      {preview.live === null && <p>Checking for runs already waiting or running in this project.</p>}
      {preview.live === true && <p data-already-live="">One is already waiting or running in this project. Starting another queues a second run.</p>}
    </div>
  );
}

/**
 * The line after a task is started: that nothing had changed, or how the run
 * stands now and a link to its panel. A run still in the queue says it waits
 * for a worker and what holds it, as the run itself names it.
 */
export function StartedLine({ started }: { started: StartedRun }) {
  const { answer } = started;
  const frame = 'flex flex-wrap items-baseline gap-x-s3 gap-y-s1 rounded-control border border-line bg-ok-bg px-s3 py-s2 t-small text-ink-2';
  if ('outcome' in answer) {
    return (
      <p role="status" className={frame} data-started="unchanged">
        <span>Nothing has changed since the last run, so Myco didn’t start one and spent nothing.</span>
      </p>
    );
  }
  return <StartedRunLine started={started} runId={answer.runId} queued={answer.queued} className={frame} />;
}

const startedState = {
  pending: 'pending', queued: 'queued', running: 'running', skipped: 'skipped', completed: 'finished', failed: 'finished',
} as const satisfies Record<RunStatus, string>;

function StartedRunLine({ started, runId, queued, className }: { started: StartedRun; runId: string; queued: boolean; className: string }) {
  const detail = useRunDetail(started.projectId, runId, { retry: false });
  const run = detail.data?.run;
  const status = run?.status ?? (queued ? 'queued' : 'running');
  const noun = `The ${taskWords(started.task).run[0]}`;
  const startFailed = status === runStatus.key.failed && run?.errorCode === 'task_start_failed';
  const decoded = runStatus.decode(status);
  const state = startFailed ? 'start-failed' : typeof decoded === 'string' ? startedState[decoded] : 'unknown';
  const held = queuedRunSentence(run?.waitReason ?? run?.heldBy ?? 'worker', run?.fleetWait?.reason);
  const reason = startFailed ? (run?.errorReason ?? run?.error)?.trim() : undefined;
  const words = {
    'start-failed': `${noun} couldn’t start.${reason ? ` ${redactSecrets(reason)}` : ''}`,
    skipped: `${noun} was skipped because ${skipWords(run?.skipReasonCode ?? run?.skipReason ?? null)}.`,
    queued: `${noun} is queued. ${held}`,
    unknown: status,
    pending: `${noun} is starting.`,
    running: `${noun} has started.`,
    finished: `${noun} has finished.`,
  }[state];
  return (
    <p role={startFailed ? 'alert' : 'status'} className={startFailed ? className.replace('bg-ok-bg', 'bg-warn-bg') : className} data-started={state}>
      <span>{words}</span>
      <OnwardLink to={runPath(started.projectId, runId)}>Open the run</OnwardLink>
    </p>
  );
}

/** A dispatch's refusal in the reader's words, the capability it names when it names one, and whether trying again now can help. */
export function refusalOf(error: Error, task?: string): { words: string; capability: string | null; final: boolean } {
  if (error instanceof ApiError) {
    if (error.status === 429 && isDailyLimit(error.body)) return { words: dailyLimitWords(error.body), capability: null, final: true };
    if (error.status === 429 || error.status === 408) return { words: 'The server is busy. Try again in a moment.', capability: null, final: false };
    if (error.status === 409 && isCapabilityOff(error.body)) return { words: capabilityOffWords(error.body.capability), capability: error.body.capability, final: true };
    if (error.status === 403 && isFreshNeedsAdmin(error.body)) return { words: 'Only an admin can start a task fresh.', capability: null, final: false };
    const message = typeof error.body === 'object' && error.body !== null ? Reflect.get(error.body, 'message') : null;
    if (error.code === 'not_landed' && task === 'extract-curate' && typeof message === 'string' && message.trim() !== '') return { words: message, capability: null, final: true };
    const known = dispatchRefusal.has(error.code) ? DISPATCH_REFUSAL_WORDS[error.code] : undefined;
    if (known !== undefined) return { words: known, capability: null, final: true };
    if (typeof message === 'string' && message.trim() !== '') return { words: message, capability: null, final: error.status < 500 };
    return error.status >= 500
      ? { words: 'The server couldn’t start it. Try again in a moment.', capability: null, final: false }
      : { words: 'Myco couldn’t start this task. Check the project’s settings before trying again.', capability: null, final: true };
  }
  return { words: 'Couldn’t reach the server. Try again in a moment.', capability: null, final: false };
}

/** Settled dispatch refusals in the reader’s words. */
const DISPATCH_REFUSAL_WORDS: Readonly<Record<typeof dispatchRefusal.values[number], string>> = {
  not_landed: 'This task is not available yet.',
  repository_missing: 'The code map and other code tasks need this project’s repository before they can run.',
  repository_unavailable: 'Code tasks wait until the server operator sets up repository access with myco server github-app.',
  harness_unavailable: 'Myco can’t run this task here. An admin can check its setup.',
  unknown_task: 'This task isn’t available here. Refresh the page to see the available tasks.',
  unknown_project: 'This project is no longer available here. Choose another project.',
  no_instruction: 'This task has no instructions yet. An admin can check its setup.',
  no_provider: 'Search needs to be set up before this task can run. An admin can do that in Settings.',
  capability_off: 'This task is turned off for the project. An admin can turn it on in Project settings.',
};
