import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { agoWords, dateTimeWords } from '@goondocks/myco-shared/time-words';
import { ActionLink, CommandBlock, ErrorState, StatusChip, Switch, type Tone } from '../../../design';
import { refusalText } from '../../../hooks/use-access';
import { useIsAdmin } from '../../../hooks/use-me';
import { fetchJson, postJson } from '../../../lib/api';
import type { RunnerRow } from '../../../lib/wire';
import { live } from '../../../lib/live';
import { runnerPath, RUNS_PATH } from '../../../routes/nav';
import type { RunHoursAnswer } from '../../runs/RunsPage';
import { countsOf, endedWords, finishedIn } from '../../runs/timeline';
import { AdminSection, RowCard, SettingRow } from '../AdminFrame';
import { RunnerList } from '../agents/RunnerList';
import { refreshFleet } from '../runners/refresh-fleet';
import { taskWords } from '@goondocks/myco-shared/task-words';
import { RemoveRunnerRow, RunnerMenu } from './RunnerControls';
import { RunnerDetails } from './RunnerDetails';

const DISPLAY_TONE: Readonly<Record<string, Tone>> = { Online: 'ok', Busy: 'ok', 'Not ready': 'warn' };

/**
 * Whether the machine runs Myco's work: one card per runner registration on it, each with its own id and every control
 * targeting that registration alone; the registrations removed from it; else that it runs none and what makes it a runner.
 */
export function WorkPart({ runners, read, captureContinues }: {
  runners: readonly RunnerRow[];
  read: { settled: boolean; error: unknown; retry: () => void };
  captureContinues: boolean;
}) {
  const live = runners.filter((runner) => runner.state !== 'removed');
  const removed = runners.filter((runner) => runner.state === 'removed');
  const known = read.settled && read.error == null;
  return (
    <AdminSection id="work" title="Does it do Myco’s work?">
      {read.error != null && <ErrorState error={read.error} onRetry={read.retry}><p>Which runners are on it couldn’t all be read.</p></ErrorState>}
      {live.map((runner) => <RunnerCard key={runner.id} runner={runner} captureContinues={captureContinues} />)}
      {live.length === 0 && (
        <RowCard label="Does it do Myco’s work?">
          {known ? <NotARunner captures={captureContinues} removedAt={removed.length === 0 ? null : Math.max(...removed.map((runner) => runner.removedAt ?? 0))} />
            : <p className="px-s4 py-s4 t-small text-muted">{read.error == null ? 'Reading whether it runs Myco’s work…' : 'Unknown until the runners can be read.'}</p>}
        </RowCard>
      )}
      {removed.length > 0 && (
        <RowCard label="Removed runner registrations">
          {removed.map((runner) => (
            <div key={runner.id} id={`runner-${runner.id}`} className="flex scroll-mt-s6 flex-col gap-s2 px-s4 py-s3 sm:flex-row sm:items-center sm:justify-between" data-removed-runner={runner.id}>
              <span className="t-small text-muted">{`${runner.name} was removed as a runner ${agoWords(runner.removedAt)}.`}</span>
              <ActionLink to={runnerPath(runner.id)}>{`${runner.name}’s check-ins`}</ActionLink>
            </div>
          ))}
        </RowCard>
      )}
    </AdminSection>
  );
}

/** A machine that runs no Myco work: "No", or no longer, and what makes it a runner. A removed one clears its old registration first. */
function NotARunner({ captures, removedAt }: { captures: boolean; removedAt: number | null }) {
  return (
    <SettingRow
      stacked
      label={removedAt === null ? 'No' : 'Not any more'}
      note={removedAt === null
        ? `${captures ? 'It only captures. ' : ''}To have it take learning, titles and code maps, run this on it; it then appears under Settings › Agents.`
        : `It was removed as a runner ${agoWords(removedAt)}. To have it take Myco’s work again, run these on it, in this order.`}
      control={removedAt === null ? <CommandBlock command={`myco runner register ${window.location.origin}`} className="w-full" /> : (
        <div className="flex w-full flex-col gap-s2">
          <CommandBlock caption="Clear its old registration:" command={`myco runner uninstall --server ${window.location.origin}`} />
          <CommandBlock caption="Register it again, then approve it from the link it shows:" command={`myco runner register ${window.location.origin}`} />
          <CommandBlock caption="Start it at login:" command={`myco runner install --server ${window.location.origin}`} />
        </div>
      )}
    />
  );
}

/** One runner registration: its name and state, its switch, the list of agents it follows, notices, last day of runs, details and removal. */
function RunnerCard({ runner, captureContinues }: { runner: RunnerRow; captureContinues: boolean }) {
  const admin = useIsAdmin();
  const client = useQueryClient();
  const toggle = useMutation({
    mutationFn: (on: boolean) => postJson(`/api/runners/${encodeURIComponent(runner.id)}/${on ? 'resume' : 'pause'}`, {}),
    onSuccess: () => refreshFleet(client),
  });
  const on = runner.state === 'enabled';
  const switchId = `runner-enabled-${runner.id}`;
  return (
    <div id={`runner-${runner.id}`} className="scroll-mt-s6" data-runner-card={runner.id}>
      <RowCard label={runner.name}>
        <div className="flex flex-wrap items-center justify-between gap-s2 px-s4 py-s3">
          <div className="flex min-w-0 flex-wrap items-center gap-s2">
            <span className="t-body font-medium text-ink break-words">{runner.name}</span>
            <StatusChip tone={DISPLAY_TONE[runner.display] ?? 'neutral'}>{runner.display}</StatusChip>
          </div>
          {admin && <RunnerMenu runner={runner} />}
        </div>
        <SettingRow
          inline
          setting="runner-enabled"
          label={`${runner.name} runs Myco’s work`}
          htmlFor={switchId}
          note={`It takes learning, titles and code maps when it’s online. Turning this off keeps it registered but gives it no new work${runner.busy !== null && !on ? '; the run it holds can finish' : ''}.`}
          status={toggle.isError ? refusalText(toggle.error) : admin ? undefined : 'An admin can turn this on or off.'}
          refused={toggle.isError}
          control={<Switch id={switchId} aria-label={`${runner.name} runs Myco’s work`} checked={on} disabled={!admin || toggle.isPending} onCheckedChange={(checked) => toggle.mutate(checked)} />}
        />
        {admin && <RunnerList runner={runner} />}
        {(runner.retiredHarnessNotices?.length ?? 0) > 0 && (
          <div className="flex flex-col gap-s2 px-s4 py-s4" data-runner-notices="">
            {runner.retiredHarnessNotices?.map((notice) => <p key={notice} className="t-small text-ink-2">{notice}</p>)}
          </div>
        )}
        <LastDay runner={runner} />
        <div className="px-s4 py-s3"><RunnerDetails runner={runner} admin={admin} /></div>
        {admin && <RemoveRunnerRow runner={runner} captureContinues={captureContinues} />}
      </RowCard>
    </div>
  );
}

/** Its runs in the last 24 hours, counted by how each ended, and the last one that finished, with a way to see them. */
function LastDay({ runner }: { runner: RunnerRow }) {
  const hours = useQuery({
    queryKey: ['runs', 'hours', 'day', null],
    queryFn: ({ signal }) => fetchJson<RunHoursAnswer>('/api/runs/hours?window=day', signal),
    ...live<RunHoursAnswer>({ follows: ['runs'] }),
  });
  const lane = hours.data?.lanes.find((entry) => entry.runnerId === runner.id);
  const ended = countsOf(lane?.hours ?? []);
  const total = finishedIn(ended);
  const finished = [runner.lastCompleted, runner.lastFailed].filter((run) => run !== null).sort((a, b) => b.at - a.at)[0];
  const window = hours.data?.window;
  const since = window === undefined ? null : `Since ${dateTimeWords(window.since)}`;
  const counting = hours.data?.counted === false;
  const counts = hours.isPending ? 'Counting its runs…'
    : hours.isError ? 'Its runs couldn’t be counted.'
    : total === 0 ? (counting ? `${since}, none counted yet; earlier runs are still being counted.` : `${since}, no runs finished on it.`)
    : `${since}: ${total.toLocaleString()} ${total === 1 ? 'run' : 'runs'}, ${endedWords(ended)}.`;
  const last = finished === undefined ? '' : ` The last to finish: ${taskWords(finished.task).name}${finished.projectName === null ? '' : ` · ${finished.projectName}`}, ${agoWords(finished.at)}.`;
  return (
    <SettingRow
      setting="runner-last-day"
      label="Its recent runs"
      note={<span data-runner-last-day="">{`${counts}${last}`}</span>}
      status={counting && total > 0 ? 'Earlier runs are still being counted, so this may read low.' : undefined}
      details={hours.isError ? <ErrorState error={hours.error} onRetry={() => void hours.refetch()} /> : undefined}
      control={<div className="flex flex-wrap items-center justify-end gap-s3">
        <ActionLink to={`${RUNS_PATH}?runner=${encodeURIComponent(runner.id)}`}>See its runs</ActionLink>
        <ActionLink to={runnerPath(runner.id)}>{`${runner.name}’s check-ins`}</ActionLink>
      </div>}
    />
  );
}
