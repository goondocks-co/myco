import type { AgentsList } from '@goondocks/myco-shared/agents-list';
import { Button } from '../../../design';
import { cn } from '../../../lib/cn';
import type { AgentTask } from './AgentDialog';
import { entriesOf, entryName, loginIsTheProblem, noticeWords } from './words';

/** What needs saying above the list: work that moved to a later entry, or stopped, each with the login that ends it. */
export function Notices({ list, onTask }: { list: AgentsList; onTask: (task: AgentTask) => void }) {
  return list.notices.map((notice) => {
    const { title, text } = noticeWords(notice, list, Date.now());
    const scope = notice.runnerIds.find((id) => list.ownLists[id]?.some((entry) => entry.id === notice.entryId)) ?? null;
    const entries = entriesOf(list, scope);
    const entry = entries.find((each) => each.id === notice.entryId);
    const standing = list.runners.filter((runner) => notice.runnerIds.includes(runner.id)).flatMap((runner) => runner.standings).find((each) => each.entryId === notice.entryId);
    const stopped = notice.kind === 'stopped';
    return (
      <section key={`${notice.kind} ${notice.entryId} ${notice.runnerIds.join(' ')}`} role="alert" data-agent-notice={notice.kind}
        className={cn('flex flex-col items-start gap-s2 rounded-card border bg-surface-1 px-s4 py-s4', stopped ? 'border-bad' : 'border-warn')}>
        <h2 className={cn('t-body font-medium', stopped ? 'text-bad' : 'text-warn')}>{title}</h2>
        <p className="max-w-measure t-body text-ink">{text}</p>
        {entry !== undefined && (standing === undefined || loginIsTheProblem(standing))
          && <Button variant="primary" className="h-auto min-h-control whitespace-normal py-s2 text-left" onClick={() => onTask({ mode: 'login', scope, entry })}>Give {entryName(list, entry, entries)} a new login</Button>}
      </section>
    );
  });
}
