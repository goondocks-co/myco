import type { SignalsAnswer } from '@goondocks/myco-shared/signals';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { Button, Card, ReadState } from '../../design';
import { decisionRefusalText, useSignalDecisions, useSignals, useUndoDecision } from '../../hooks/use-signals';
import { cameOf, decidedAbout } from './decision-words';

/**
 * What was decided of the signals that needed a person, the newest first, and what came of it: the server's, by its
 * administrators, or with `machineId` those of one of the viewer's own machines. Nothing where nothing was decided yet.
 */
export function Decisions({ signals, projectName, now, machineId }: { machineId?: string; signals?: SignalsAnswer; projectName: (projectId: string) => string | null; now: number }) {
  const query = useSignalDecisions(machineId === undefined ? 'server' : 'mine');
  const listed = query.data?.decisions.filter(({ facts }) => machineId === undefined || facts.machineId === machineId);
  const mine = useSignals({ enabled: machineId !== undefined, of: 'mine' });
  const undo = useUndoDecision();
  if (listed?.length === 0 || (query.isPending && query.error === null)) return null;
  const askedAgain = new Set(((signals ?? mine.data)?.items ?? []).flatMap(({ kind, key, standing, decision }) => standing === 'needs_person' && decision !== undefined ? [`${kind}:${key}:${decision.at}`] : []));
  return (
    <Card className="flex flex-col gap-s3" data-decisions="">
      <div className="flex flex-col gap-s1">
        <h2 className="t-h2 text-ink">Decisions</h2>
        <p className="t-small text-muted">{machineId === undefined ? 'What people decided, and what came of it.' : 'What you decided about this machine.'}</p>
      </div>
      <ReadState data={listed} pending={query.isPending} error={query.error} onRetry={() => void query.refetch()} label="decisions">
        {(decisions) => (
          <ul className="flex flex-col divide-y divide-line">
            {decisions.map((entry) => ({ entry, again: askedAgain.has(`${entry.kind}:${entry.key}:${entry.at}`) })).map(({ entry, again }) => (
              <li key={entry.id} className="flex flex-wrap items-center justify-between gap-s3 py-s2 first:pt-0 last:pb-0">
                <div className="flex min-w-0 flex-col">
                  <span className="t-body text-ink">{decidedAbout(entry, projectName)}</span>
                  <span className="t-small text-muted">{cameOf(entry, again)} · {entry.by ?? 'Someone'}, {agoWords(entry.at, now)}</span>
                </div>
                {entry.canUndo && !again && <Button size="sm" variant="ghost" disabled={undo.isPending} pending={undo.isPending && undo.variables.id === entry.id} onClick={() => undo.mutate(entry)}>Undo</Button>}
              </li>
            ))}
          </ul>
        )}
      </ReadState>
      {undo.error !== null && <p role="alert" className="t-small text-bad">{decisionRefusalText(undo.error)}</p>}
    </Card>
  );
}
