import { useState } from 'react';
import { ActionLink, Button, ErrorState } from '../../../design';
import { useAgentsList } from '../../../hooks/use-agents';
import { useSettings } from '../../../hooks/use-settings';
import type { RunnerRow } from '../../../lib/api';
import { AGENTS_ADDRESS } from '../../../routes/nav';
import { AgentDialog, type AgentTask } from './AgentDialog';
import { AgentList } from './AgentList';
import { kept, useListChanges } from './use-list-changes';
import { SCHEDULE_LEAF } from './WhenItWorks';
import { runnerNowWords } from './WhereItRuns';
import { entriesOf, ruleWords, runnerProblems, waitingWords } from './words';

/**
 * Which list a runner follows, for an administrator: the server's, with what it does now and what it passes over, or
 * its own, changed here, with a way back to the server's.
 */
export function RunnerList({ runner }: { runner: RunnerRow }) {
  const read = useAgentsList();
  const settings = useSettings();
  const changes = useListChanges();
  const [task, setTask] = useState<AgentTask | null>(null);
  const list = read.data;
  const works = settings.data?.leaves.find((leaf) => leaf.leaf === SCHEDULE_LEAF)?.effective === true;
  const mine = list?.runners.find((each) => each.id === runner.id);
  if (list === undefined || mine === undefined) {
    return read.isError ? <div className="px-s4 py-s4"><ErrorState error={read.error} onRetry={() => void read.refetch()}><p>Who does the work on it couldn’t be read.</p></ErrorState></div>
      : <p className="px-s4 py-s4 t-small text-muted">{read.isPending ? 'Reading who does the work on it…' : 'Who does the work on it is not known yet.'}</p>;
  }
  const entries = entriesOf(list, mine.ownList ? runner.id : null);
  const waits = waitingWords(mine);
  const problems = mine.ownList ? [] : runnerProblems(list, runner.id);
  const own = () => void changes.change({ list, scope: runner.id, entries: kept(list.entries), said: () => `${runner.name} has a list of its own now` });
  const server = () => void changes.change({ list, scope: runner.id, entries: null, said: () => `${runner.name} uses the server’s list now` });
  return (
    <div className="flex flex-col gap-s3 px-s4 py-s4" data-runner-agents={mine.ownList ? 'own' : 'server'}>
      <div className="flex flex-col gap-s3 sm:flex-row sm:items-start sm:justify-between sm:gap-s6">
        <div className="flex min-w-0 max-w-measure flex-col gap-s1">
          <h3 className="t-body font-medium text-ink">{mine.ownList ? 'It has a list of its own' : 'It uses the server’s list'}</h3>
          <p className="t-small text-ink-2">{runnerNowWords(list, mine, runner, works)}{waits === null ? '' : ` ${waits}`}</p>
          {problems.map((words) => <p key={words} className="t-small text-bad">{words}</p>)}
          {mine.ownList && <p className="t-small text-muted">{entries.length === 0 ? 'While its list is empty, no agent works here. Choose an agent, or go back to the server’s list.' : ruleWords(entries)}</p>}
          {changes.error !== null && !mine.ownList && <p role="alert" className="t-small text-bad">{changes.error}</p>}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-s3">
          <ActionLink to={AGENTS_ADDRESS}>Open the server’s list</ActionLink>
          {mine.ownList ? <Button disabled={changes.pending} onClick={server}>Use the server’s list</Button> : <Button disabled={changes.pending} onClick={own}>{`Give ${runner.name} its own list`}</Button>}
        </div>
      </div>
      {mine.ownList && <AgentList list={list} scope={runner.id} works={works} changes={changes} onTask={setTask} />}
      {task !== null && <AgentDialog task={task} list={list} works={works} changes={changes} onClose={() => setTask(null)} />}
      {changes.shown}
    </div>
  );
}
