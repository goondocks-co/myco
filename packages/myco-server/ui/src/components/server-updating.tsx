import { serverCommand } from '@goondocks/myco-shared/server-update-words';
import { Card, HealthDot } from '../design';
import { useServerUpdating } from '../hooks/use-server-updating';
import type { Updating } from '../lib/update-wait';

const TITLE = 'The server is updating';
/** What to do about an update that goes on too long, with the command the server said it takes. */
const lasting = ({ target }: Updating): string => `If this lasts more than a few minutes, run ${serverCommand('update', target)} on the machine that keeps this server up to date.`;

/** Said once above the page while an update holds the server: the page keeps what it last read and catches up by itself. */
export function ServerUpdatingNotice({ admin }: { admin: boolean }) {
  const updating = useServerUpdating();
  if (updating === null) return null;
  return (
    <Card role="status" className="mb-s6 flex items-start gap-s3" data-server-updating="">
      <span className="flex h-lh shrink-0 items-center t-body"><HealthDot tone="warn" label="Updating" /></span>
      <div className="flex min-w-0 flex-col gap-s1">
        <p className="t-body font-medium text-ink">{TITLE}</p>
        <p className="max-w-measure t-small text-muted">
          This page shows what it last read and catches up by itself. Changes can’t be saved until the update finishes.{admin ? ` ${lasting(updating)}` : ''}
        </p>
      </div>
    </Card>
  );
}

/** The whole view when the dashboard is opened during an update, before the sign-in can be checked. */
export function ServerUpdatingScreen({ updating }: { updating: Updating }) {
  return (
    <main role="status" className="flex min-h-screen flex-col items-center justify-center gap-s4 bg-bg p-gutter text-center" data-server-updating="">
      <h1 className="t-display text-ink">{TITLE}</h1>
      <p className="max-w-measure t-body text-muted">This page opens by itself when the update finishes. {lasting(updating)}</p>
    </main>
  );
}
