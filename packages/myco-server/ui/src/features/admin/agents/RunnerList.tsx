import type { AgentsList, RunnerOnList } from '@goondocks/myco-shared/agents-list';
import { ActionLink, Button, ErrorState, StatusChip } from '../../../design';
import { useAgentsList } from '../../../hooks/use-agents';
import { useSettings } from '../../../hooks/use-settings';
import type { RunnerRow } from '../../../lib/api';
import { harnessLabel } from '../../../lib/harness';
import { AGENTS_ADDRESS } from '../../../routes/nav';
import { kept, useListChanges } from './use-list-changes';
import { SCHEDULE_LEAF } from './WhenItWorks';
import { runnerNowWords } from './WhereItRuns';
import { entriesOf, loginOf, ownListAnchor, PAYS_WORDS, standingOf, waitingWords } from './words';

/**
 * Which list a runner follows and how it stands there, for an administrator. The runner can be given a list of its own
 * and returned to the server's here; who is on either list, and each login, is changed on Settings › Agents.
 */
export function RunnerList({ runner }: { runner: RunnerRow }) {
  const read = useAgentsList();
  const settings = useSettings();
  const changes = useListChanges();
  const list = read.data;
  const works = settings.data?.leaves.find((leaf) => leaf.leaf === SCHEDULE_LEAF)?.effective === true;
  const mine = list?.runners.find((each) => each.id === runner.id);
  if (list === undefined || mine === undefined) {
    return read.isError ? <div className="px-s4 py-s4"><ErrorState error={read.error} onRetry={() => void read.refetch()}><p>Who does the work on it couldn’t be read.</p></ErrorState></div>
      : <p className="px-s4 py-s4 t-small text-muted">{read.isPending ? 'Reading who does the work on it…' : 'Who does the work on it is not known yet.'}</p>;
  }
  const waits = waitingWords(mine);
  const own = () => void changes.change({ list, scope: runner.id, entries: kept(list.entries), said: () => `${runner.name} has a list of its own now` });
  return (
    <div className="flex flex-col gap-s4 px-s4 py-s4" data-runner-agents={mine.ownList ? 'own' : 'server'}>
      <div className="flex min-w-0 max-w-measure flex-col gap-s1">
        <h3 className="t-body font-medium text-ink">{mine.ownList ? 'It has a list of its own' : 'It uses the server’s list'}</h3>
        <p className="t-small text-ink-2">{runnerNowWords(list, mine, runner, works)}{waits === null ? '' : ` ${waits}`}</p>
      </div>
      <RunnerStandings list={list} runner={mine} works={works} />
      {changes.error !== null && <p role="alert" className="t-small text-bad">{changes.error}</p>}
      <div className="flex flex-wrap items-center gap-s3">
        <ActionLink to={listAddress(mine)}>Change it in Settings › Agents</ActionLink>
        {mine.ownList ? <ServerListButton list={list} runner={mine} changes={changes} /> : <Button disabled={changes.pending} onClick={own}>{`Give ${runner.name} its own list`}</Button>}
      </div>
      {changes.shown}
    </div>
  );
}

/** Where the list a runner follows is changed. */
export const listAddress = (runner: RunnerOnList): string => (runner.ownList ? `${AGENTS_ADDRESS}#${ownListAnchor(runner.id)}` : AGENTS_ADDRESS);

/** Returns a runner that has a list of its own to the server's. */
export function ServerListButton({ list, runner, changes }: { list: AgentsList; runner: RunnerOnList; changes: ReturnType<typeof useListChanges> }) {
  return <Button disabled={changes.pending} onClick={() => void changes.change({ list, scope: runner.id, entries: null, said: () => `${runner.name} uses the server’s list now` })}>Use the server’s list</Button>;
}

/** The list one runner follows, in order, with how each entry stands on that runner alone. */
export function RunnerStandings({ list, runner, works }: { list: AgentsList; runner: RunnerOnList; works: boolean }) {
  const now = Date.now();
  const entries = entriesOf(list, runner.ownList ? runner.id : null);
  if (entries.length === 0) return <p className="t-small text-muted">No agent is on its list.</p>;
  return (
    <ol className="flex flex-col gap-s3" aria-label={`Who does Myco’s work on ${runner.name}`} data-runner-standings="">
      {entries.map((entry, index) => {
        const login = loginOf(list, entry);
        const standing = standingOf(entry, [runner], { works, now });
        return (
          <li key={entry.id} className="flex min-w-0 flex-col gap-s1">
            <div className="flex flex-wrap items-center gap-x-s3 gap-y-s1">
              <span className="t-small text-ink">{index + 1}. {harnessLabel(entry.agent)}</span>
              {standing.chips.map((chip) => <StatusChip key={chip.words} tone={chip.tone}>{chip.words}</StatusChip>)}
            </div>
            <span className="t-small text-muted break-words">{login === undefined ? 'Its login is gone. Give it a new one.' : `${login.name} · ${PAYS_WORDS[login.pays]}`}</span>
            {standing.problems.map((words) => <p key={words} className="max-w-measure t-small text-bad">{words}</p>)}
          </li>
        );
      })}
    </ol>
  );
}
