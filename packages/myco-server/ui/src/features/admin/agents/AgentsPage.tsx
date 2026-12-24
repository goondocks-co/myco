import { useState } from 'react';
import { ErrorState, LoadingState } from '../../../design';
import { useAgentsList } from '../../../hooks/use-agents';
import { AdminSection } from '../AdminFrame';
import type { LeafRow } from '../settings/wire';
import { AgentDialog, type AgentTask } from './AgentDialog';
import { AgentList } from './AgentList';
import { Notices } from './Notices';
import { ServerListButton } from './RunnerList';
import { useListChanges } from './use-list-changes';
import { SCHEDULE_LEAF, WhenItWorks } from './WhenItWorks';
import { WhereItRuns } from './WhereItRuns';
import { entriesOf, ownListAnchor, ruleWords } from './words';

/** Where the list of who does the work sits on its page. */
export const AGENTS_ANCHOR = 'agents';

/** Settings › Agents: who does Myco's work and in what order, when it works and for how much, and where it runs. */
export function AgentsPage({ rows }: { rows: ReadonlyMap<string, LeafRow> }) {
  const read = useAgentsList();
  const changes = useListChanges();
  const [task, setTask] = useState<AgentTask | null>(null);
  const works = rows.get(SCHEDULE_LEAF)?.effective === true;
  const list = read.data;
  return (
    <>
      {list !== undefined && <Notices list={list} onTask={setTask} />}
      <AdminSection id={AGENTS_ANCHOR} title="Who does Myco’s work" description={list === undefined ? undefined : ruleWords(list.entries)}>
        {read.isError && <ErrorState error={read.error} onRetry={() => void read.refetch()}><p>{list === undefined ? 'Who does the work couldn’t be read.' : 'This may be out of date: the list couldn’t be read again.'}</p></ErrorState>}
        {read.isPending && <LoadingState label="Reading who does the work" count={2} />}
        {list !== undefined && <AgentList list={list} scope={null} works={works} changes={changes} onTask={setTask} />}
      </AdminSection>
      {list?.runners.filter((runner) => runner.ownList).map((runner) => {
        const entries = entriesOf(list, runner.id);
        return (
          <AdminSection key={runner.id} id={ownListAnchor(runner.id)} title={`Who does Myco’s work on ${runner.name}`} actions={<ServerListButton list={list} runner={runner} changes={changes} />}
            description={entries.length === 0 ? 'While its list is empty, no agent works here. Choose an agent, or go back to the server’s list.' : ruleWords(entries)}>
            <AgentList list={list} scope={runner.id} works={works} changes={changes} onTask={setTask} />
          </AdminSection>
        );
      })}
      <WhenItWorks rows={rows} />
      <WhereItRuns list={list} works={works} />
      {task !== null && list !== undefined && <AgentDialog task={task} list={list} works={works} changes={changes} onClose={() => setTask(null)} />}
      {changes.shown}
    </>
  );
}
