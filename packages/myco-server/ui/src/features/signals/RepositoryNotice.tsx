import { Card } from '../../design';
import { useSignals } from '../../hooks/use-signals';
import { useIsAdmin } from '../../hooks/use-me';
import { listedSignals, NeedsYouItem } from './NeedsYou';
import { signalWords } from './words';

/** A project's code requirements beside its work. */
export function RepositoryNotice({ projectId, projectName, now }: {
  projectId: string | null; projectName: (id: string) => string | null; now: number;
}) {
  const admin = useIsAdmin();
  const query = useSignals({ enabled: admin && projectId !== null, of: { projectId: projectId ?? '' } });
  if (!admin || projectId === null) return null;
  const items = listedSignals(query.data);
  if (items.length === 0) return null;
  return <Card data-repository-notice="">
    <h2 className="t-h2 text-ink">Needs you</h2>
    <ul>{items.map(item => <NeedsYouItem key={`${item.kind}:${item.key}`} item={item} words={signalWords(item, now, projectName)} now={now} />)}</ul>
  </Card>;
}
