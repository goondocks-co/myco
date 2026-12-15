import { useState } from 'react';
import { SPORE_ERASE_KEPT_WORDS, SPORE_ERASE_WORDS } from '@goondocks/myco-shared/spore-erase-words';
import { dateTimeWords } from '@goondocks/myco-shared/time-words';
import { sporeEraseKept } from '@goondocks/myco-shared/vocabulary';
import { Button, ConfirmDialog } from '../../design';
import { useEraseSpore } from '../../hooks/use-knowledge';
import { ApiError } from '../../lib/api';
import { useMemberNames } from '../admin/members';
import type { SporeFields } from './wire';

/** An erased spore says so first: who erased it and when, and what its page still holds. */
export function ErasedNote({ spore, now }: { spore: SporeFields; now: number }) {
  const nameOf = useMemberNames();
  if (spore.erasedAt == null) return null;
  return (
    <div role="note" className="flex flex-col gap-s1 rounded-card border border-line bg-surface-2 px-s4 py-s3" data-spore-erased="">
      <p className="t-small font-medium text-ink">Erased by {nameOf(spore.erasedBy ?? null) ?? 'an administrator'}, {dateTimeWords(spore.erasedAt, now)}.</p>
      <p className="t-small text-ink-2">Its words were cleared for good, with the reasons recorded about it. Its type, creation date and what it replaced or was replaced by stay here. Records it names can still repeat the text.</p>
    </div>
  );
}

function refusalWords(error: Error | null): string | null {
  if (error === null) return null;
  if (error instanceof ApiError && error.code === 'spore_changed') return 'This spore changed after the page showed it, and nothing was erased. Reload the page and try again.';
  if (error instanceof ApiError && (error.code === 'not_admin' || error.status === 403)) return 'Only the owner or an administrator can erase a spore. Nothing was erased.';
  return 'Myco couldn’t confirm the erase. Reload this page to see whether it happened before trying again.';
}

/**
 * An admin's erase of a spore that holds something it must not, confirmed by what it removes and what it does not reach. The dialog asks about the spore and
 * revision the page showed when it opened; one that changes while it is open is not erased by it, and has to be read and asked about again.
 */
export function SporeErase({ projectId, spore }: { projectId: string; spore: SporeFields }) {
  const erase = useEraseSpore(projectId, spore.id);
  const [asked, setAsked] = useState<{ id: string; revision: number } | null>(null);
  if (spore.erasedAt != null) return null;
  const moved = asked !== null && !erase.isPending && (asked.id !== spore.id || asked.revision !== spore.revision);
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => setAsked({ id: spore.id, revision: spore.revision })} data-spore-erase="">Erase</Button>
      <ConfirmDialog
        open={asked !== null}
        onOpenChange={(next) => { if (!next && !erase.isPending) { setAsked(null); erase.reset(); } }}
        title="Erase this spore?"
        description={`${SPORE_ERASE_WORDS} This can’t be undone.`}
        confirmLabel="Erase for good"
        pending={erase.isPending}
        confirmDisabled={moved}
        error={refusalWords(erase.error) ?? (moved ? 'This spore changed while this was open, and nothing was erased. Close this, read it as it is now, then choose Erase again.' : null)}
        onConfirm={() => { if (asked !== null && !moved && !erase.isPending) erase.mutate(asked.revision, { onSuccess: () => setAsked(null) }); }}
      >
        <div className="flex flex-col gap-s2 t-small text-ink-2" data-spore-erase-kept="">
          <p>If it holds a secret, replace the secret at its source first.</p>
          <p className="font-medium text-ink">The same text can still be in:</p>
          <ul className="flex list-disc flex-col gap-s1 pl-s5">
            {sporeEraseKept.values.map((what) => <li key={what}>{SPORE_ERASE_KEPT_WORDS[what]}</li>)}
          </ul>
        </div>
      </ConfirmDialog>
    </>
  );
}
