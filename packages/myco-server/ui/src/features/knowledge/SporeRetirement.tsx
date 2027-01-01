import { useState } from 'react';
import { dateTimeWords } from '@goondocks/myco-shared/time-words';
import { Button, ConfirmDialog, Textarea } from '../../design';
import { useChangeSpore, type SporeChange } from '../../hooks/use-knowledge';
import { ApiError } from '../../lib/api';
import { useMemberNames } from '../admin/members';
import type { SporeArticleAnswer, SporeResolutionFields } from './wire';
import { DEFAULT_SPORE_STATUS, RETIRED_SPORE_STATUS } from './words';

/** Who made a change of status, as the words after its verb: a member by name, Myco's run, an access key, or null when no one is named. */
function changedBy(change: SporeResolutionFields, nameOf: (id: string | null) => string | null): string | null {
  switch (change.authorKind) {
    case 'member': return `by ${nameOf(change.author) ?? 'a member'}`;
    case 'run': return 'by Myco in one of its runs';
    case 'grant': return 'with an access key';
    case null:
    case 'imported':
    default: return null;
  }
}

/** A retired spore says so first: who retired it, when, and why. */
export function RetiredNote({ change, now }: { change: SporeResolutionFields | null; now: number }) {
  const nameOf = useMemberNames();
  const retired = change !== null && change.action === RETIRED_SPORE_STATUS;
  const by = retired ? changedBy(change, nameOf) : null;
  return (
    <div role="note" className="flex flex-col gap-s1 rounded-card border border-line bg-surface-2 px-s4 py-s3" data-spore-retired="">
      <p className="t-small font-medium text-ink">
        {retired ? `${by === null ? 'Retired' : `Retired ${by}`}, ${dateTimeWords(change.createdAt, now)}.` : 'This spore was retired.'}
      </p>
      {retired && change.reason !== null && change.reason.trim() !== '' && <p className="t-small text-ink-2" data-spore-retired-reason="">Why: {change.reason}</p>}
    </div>
  );
}

/** Who restored a current spore and when, as the value of its Restored fact ("by Ada, Nov 15, 16:21"); null when its newest change was not a restore. */
export function useRestoredWords(change: SporeResolutionFields | null, now: number): string | null {
  const nameOf = useMemberNames();
  if (change === null || change.action !== 'restore') return null;
  const by = changedBy(change, nameOf);
  const when = dateTimeWords(change.createdAt, now);
  return by === null ? when : `${by}, ${when}`;
}

/** Why a change was refused, in the reader's words. */
function refusalWords(error: Error | null, retiring: boolean): string | null {
  if (error === null) return null;
  if (error instanceof ApiError && error.code === 'spore_changed') return 'This spore changed after the page showed it, and nothing was changed. Reload the page and try again.';
  if (error instanceof ApiError && error.code === 'spore_replaced') return 'This spore was replaced, so it can’t be restored, and nothing was changed.';
  return retiring ? 'The spore couldn’t be retired. Try again.' : 'The spore couldn’t be restored. Try again.';
}

/** The change a person asked for: what it does, and the spore and revision the page showed them then. */
interface Asked { retiring: boolean; id: string; revision: number }

/**
 * An admin's control over a spore's status: retire a current spore, with the reason it no longer holds, or restore one retired
 * with nothing in its place. Each passes through a confirmation, retiring only once a reason is written. It is made to the
 * spore and revision the page showed when the dialog opened; one that changes while it is open is left as it is, and has to
 * be read and asked about again. A replaced or merged spore offers neither: it leads to what replaced it.
 */
export function SporeStatusControl({ projectId, answer }: { projectId: string; answer: SporeArticleAnswer }) {
  const { spore } = answer;
  const change = useChangeSpore(projectId, spore.id);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [reason, setReason] = useState('');
  const current = spore.status === DEFAULT_SPORE_STATUS;
  const offered = current || spore.status === RETIRED_SPORE_STATUS;
  if (!offered && asked === null) return null;
  const retiring = asked?.retiring ?? current;
  const moved = asked !== null && !change.isPending && change.error === null && (asked.id !== spore.id || asked.revision !== spore.revision);
  const done = () => { setAsked(null); setReason(''); change.reset(); };
  const request = (): SporeChange | null => {
    if (asked === null || moved) return null;
    if (!asked.retiring) return { action: 'restore', revision: asked.revision };
    const why = reason.trim();
    return why === '' ? null : { action: 'retire', reason: why, revision: asked.revision };
  };
  const submit = () => {
    const wanted = request();
    if (change.isPending || wanted === null) return;
    change.mutate(wanted, { onSuccess: () => { setAsked(null); setReason(''); } });
  };
  return (
    <>
      {offered && (
        <Button size="sm" variant="secondary" onClick={() => setAsked({ retiring: current, id: spore.id, revision: spore.revision })} data-spore-change={current ? 'retire' : 'restore'}>
          {current ? 'Retire' : 'Restore'}
        </Button>
      )}
      <ConfirmDialog
        open={asked !== null}
        onOpenChange={(next) => { if (!next && !change.isPending) done(); }}
        title={retiring ? 'Retire this spore?' : 'Restore this spore?'}
        description={retiring
          ? 'Myco stops serving it to your agents and search leaves it out. It stays readable here with your reason, and can be restored.'
          : 'It becomes current again now, and search by words finds it at once. Myco serves it to your agents, and search by meaning finds it, once Myco has indexed it again, usually within a few minutes.'}
        confirmLabel={retiring ? 'Retire spore' : 'Restore spore'}
        tone="primary"
        pending={change.isPending}
        confirmDisabled={request() === null}
        error={refusalWords(change.error, retiring) ?? (moved ? 'This spore changed while this was open, and nothing was changed. Close this, read it as it is now, then choose again.' : null)}
        onConfirm={submit}
      >
        {retiring && (
          <div className="flex flex-col gap-s1">
            <label htmlFor="spore-retire-reason" className="t-small text-muted">Why it no longer holds</label>
            <Textarea id="spore-retire-reason" value={reason} onChange={(e) => setReason(e.target.value)} required />
          </div>
        )}
      </ConfirmDialog>
    </>
  );
}
