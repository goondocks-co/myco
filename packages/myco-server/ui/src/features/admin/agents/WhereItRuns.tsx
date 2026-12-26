import { useState } from 'react';
import type { AgentsList, RunnerOnList } from '@goondocks/myco-shared/agents-list';
import { ActionLink, Button, CommandBlock, ErrorState, LoadingState, ShowMore, StatusChip } from '../../../design';
import { useRunnerPages } from '../../../hooks/use-fleet';
import type { RunnerRow } from '../../../lib/api';
import { runnerMachinePath } from '../../../routes/nav';
import { AdminSection, RowCard } from '../AdminFrame';
import { lastRunWords, runnerDoing, type RunnerFacts } from '../machine/words';
import { harnessLabel } from '../../../lib/harness';
import { doerOn, entriesOf, entryName, needsUpdate, waitingWords } from './words';

/** What a runner does with its list now, by the state every page gives it: at work, ready and with which entry, or why it takes nothing. */
export function runnerNowWords(list: AgentsList, runner: RunnerOnList, record: (RunnerFacts & Pick<RunnerRow, 'agentWork'>) | undefined): string {
  const entries = entriesOf(list, runner.ownList ? runner.id : null);
  const doing = entries.find((entry) => entry.id === doerOn(runner));
  // An empty list of its own is why the server finds no agent for it, so that is said and not the server's "Not ready".
  const ownEmpty = runner.ownList && entries.length === 0;
  if (record !== undefined && !['Online', 'Busy', 'Offline', ...(ownEmpty ? ['Not ready'] : [])].includes(record.display)) {
    const why = runnerDoing(record);
    return `${record.display === 'Not ready' && !why.startsWith('Not ready') ? 'Not ready. ' : ''}${why}.`;
  }
  if (!runner.connected) return 'Not in contact now.';
  if (record !== undefined && record.busy !== null) {
    const running = record.agentWork?.find((standing) => standing.running !== undefined)?.running;
    return running === undefined ? 'Working now.' : `Working now with ${harnessLabel(running)}.`;
  }
  if (entries.length === 0) return ownEmpty ? 'No agent work here: its own list is empty.' : 'Ready.';
  if (doing === undefined) return 'Waiting: no agent can run.';
  return `Ready. ${entryName(list, doing, entries)} takes the next job.`;
}

/** "Where it runs": one row per runner, what it does now, whose list it uses and whether it needs an update; and how to add one. */
export function WhereItRuns({ list }: { list: AgentsList | undefined }) {
  const { query, runners: all, total } = useRunnerPages();
  const [adding, setAdding] = useState(false);
  const now = Date.now();
  const runners = all.filter((runner) => runner.state !== 'removed');
  const none = query.isSuccess && !query.hasNextPage && runners.length === 0;
  return (
    <AdminSection id="runners" title="Where it runs">
      {query.isError && <ErrorState error={query.error} onRetry={() => void (query.isFetchNextPageError ? query.fetchNextPage() : query.refetch())} />}
      <RowCard label="Where it runs">
        {query.isPending && <LoadingState label="Reading the runners" count={2} />}
        {runners.map((runner) => {
          const onList = list?.runners.find((each) => each.id === runner.id);
          const waits = onList === undefined || !onList.connected ? null : waitingWords(onList);
          return (
            <div key={runner.id} className="flex flex-col gap-s3 px-s4 py-s4 sm:flex-row sm:items-start sm:justify-between sm:gap-s6" data-runner-row={runner.id}>
              <div className="flex min-w-0 flex-col gap-s1">
                <div className="flex flex-wrap items-center gap-x-s3 gap-y-s1">
                  <h3 className="t-body font-medium text-ink break-words">{runner.name}</h3>
                  {needsUpdate(runner) && <StatusChip tone="warn">Needs an update</StatusChip>}
                </div>
                {onList !== undefined && list !== undefined && <span className="t-small text-ink-2" data-runner-now="">{runnerNowWords(list, onList, runner)}</span>}
                {waits !== null && <span className="t-small text-warn">{waits}</span>}
                {needsUpdate(runner) && <span className="t-small text-warn">Its Myco is too old to test a login. Run <code className="t-mono">myco runner update</code> on it.</span>}
                <span className="t-small text-muted">{lastRunWords(runner, now)}</span>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-s3">
                {onList !== undefined && <span className="t-small text-muted" data-runner-list="">{onList.ownList ? 'Has a list of its own' : 'Uses the list above'}</span>}
                <ActionLink to={runnerMachinePath(runner)} aria-label={`Manage ${runner.name}`}>Manage</ActionLink>
              </div>
            </div>
          );
        })}
        {(query.hasNextPage || query.isFetchingNextPage) && (
          <div className="px-s4 py-s3"><ShowMore shown={all.length} total={total} noun="runners" hasMore={query.hasNextPage} pending={query.isFetchingNextPage} onMore={() => void query.fetchNextPage()} /></div>
        )}
        <div className="flex flex-col gap-s3 px-s4 py-s4">
          <div className="flex flex-col gap-s3 sm:flex-row sm:items-center sm:justify-between sm:gap-s6">
            <p className="max-w-measure t-small text-muted">
              {none ? 'No machine runs Myco’s work yet. ' : ''}
              A runner is a machine you’ve chosen to do Myco’s work, with a coding agent on it.
            </p>
            <Button className="shrink-0" onClick={() => setAdding(!adding)} aria-expanded={adding}>Add a runner</Button>
          </div>
          {adding && <div className="flex flex-col gap-s2" data-add-runner="">
            <CommandBlock caption="On the machine you want to use, run this, then approve it from the link it shows:" command={`myco runner register ${window.location.origin}`} />
            <CommandBlock caption="Then start it at login:" command="myco runner install" />
          </div>}
        </div>
      </RowCard>
    </AdminSection>
  );
}
