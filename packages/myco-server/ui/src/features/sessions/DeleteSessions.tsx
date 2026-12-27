import type { ReactNode } from 'react';
import type { OwnDeletions, SessionContents } from '@goondocks/myco-shared/session-deletion';
import { ConfirmDialog, Link } from '../../design';
import { useDeleteOwnSessions, useDeleteSession, useDeletionPreview, type ChosenPreview, type ChosenSession } from '../../hooks/use-session-deletion';
import { useStatus } from '../../hooks/use-status';
import { ApiError } from '../../lib/api';
import { KNOWLEDGE_SUFFIX, projectPath } from '../../routes/nav';
import { useListHref } from '../../routes/scope';
import { count } from './words';

const POLICY_FAILED = 'The storage policy couldn’t be read. Close this dialog and try again.';

/** How this server removes what is deleted, read while the dialog is open: `now` is null until it is known. */
function useRemoval(open: boolean, what: string): { now: string | null; label: string; failed: boolean } {
  const status = useStatus({ enabled: open });
  const target = status.error === null ? status.data?.target : null;
  return {
    now: target === 'cloudflare' ? `Removes ${what} from Myco now. The stored data is kept for at least 30 days before removal.`
      : target === 'bun' ? `Permanently removes ${what}.` : null,
    label: target === 'bun' ? 'Delete permanently' : 'Delete',
    failed: status.error !== null,
  };
}

/** What goes and what stays, by number where there is any of it. */
function Impact({ sessions, contents, spores }: { sessions: number; contents: SessionContents; spores: ReactNode }) {
  const several = sessions !== 1;
  const goes = [several ? 'their conversations' : 'its conversation',
    ...([['subagents', 'sub-agent'], ['plans', 'plan'], ['attachments', 'attachment']] as const).flatMap(([key, noun]) => contents[key] > 0 ? [count(contents[key], noun)] : [])];
  return (
    <div className="flex flex-col gap-s2 t-small text-ink-2">
      <p data-delete-goes="">Deleted: {new Intl.ListFormat('en').format(goes)}.</p>
      <p data-delete-stays="">
        {contents.spores > 0 && <>Kept for everyone: {count(contents.spores, 'spore')} learned from {several ? 'them' : 'it'}. {spores}. </>}
        Other sessions, including any {several ? 'these' : 'it'} started, stay.
      </p>
      <p className="text-muted">
        This can’t be undone, and capture and imports can’t bring {several ? 'the sessions' : 'the session'} back. Backups made before now keep the text: automatic recovery copies age out, and an export made with an earlier version stays in the server’s storage.
      </p>
    </div>
  );
}

export interface DeleteSessionDialogProps {
  chosen: ChosenSession;
  heading: string;
  contents: SessionContents;
  open: boolean;
  onClose: () => void;
  onDeleted: () => void;
}

/** The confirmation of one session's deletion, on its page. */
export function DeleteSessionDialog({ chosen, heading, contents, open, onClose, onDeleted }: DeleteSessionDialogProps) {
  const removal = useRemoval(open, `“${heading}”`);
  const deletion = useDeleteSession();
  const refused = deletion.error instanceof ApiError && deletion.error.status === 403;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => { if (!next && !deletion.isPending) { onClose(); deletion.reset(); } }}
      title="Delete this session?"
      description={removal.now ?? 'Reading how this server removes stored data…'}
      confirmLabel={removal.label === 'Delete' ? 'Delete session' : removal.label}
      confirmDisabled={removal.now === null}
      pending={deletion.isPending}
      error={refused ? 'Nothing was deleted: somebody else may now have a part in this session. Ask an admin to delete it.'
        : deletion.error ? 'The deletion couldn’t be confirmed. Try again to finish deleting this session.' : removal.failed ? POLICY_FAILED : null}
      onConfirm={() => { if (!deletion.isPending) deletion.mutate(chosen, { onSuccess: onDeleted }); }}
    >
      <Impact sessions={1} contents={contents}
        spores={<Link to={projectPath(chosen.projectId, `/sessions/${encodeURIComponent(chosen.sessionId)}?tab=spores`)} onClick={onClose}>See them</Link>} />
    </ConfirmDialog>
  );
}

/** Why some of the chosen sessions are not deleted, each reason with what to do about it. */
function keptWords({ shared, absent }: Pick<OwnDeletions, 'shared' | 'absent'>, admin: boolean): string {
  return [
    shared > 0 ? `${count(shared, 'session')} can’t be deleted here, because somebody else may have a part in ${shared === 1 ? 'it' : 'them'}. ${admin ? `Open ${shared === 1 ? 'it' : 'each one'} to delete it.` : 'Ask an admin.'}` : '',
    absent > 0 ? `${count(absent, 'session')} ${absent === 1 ? 'is' : 'are'} already gone or not yours.` : '',
  ].filter((words) => words !== '').join(' ');
}

export const deletedWords = (answer: OwnDeletions, admin: boolean): string => `${count(answer.deleted, 'session')} deleted. ${keptWords(answer, admin)}`.trim();

export interface DeleteOwnSessionsDialogProps {
  chosen: readonly ChosenSession[];
  admin: boolean;
  open: boolean;
  onClose: () => void;
  onDeleted: (answer: OwnDeletions) => void;
}

/** The one confirmation for every session a person chose from their own. */
export function DeleteOwnSessionsDialog({ chosen, admin, open, onClose, onDeleted }: DeleteOwnSessionsDialogProps) {
  const deletion = useDeleteOwnSessions();
  // The choice is counted as the dialog opened on it: a deletion under way changes no number the person agreed to.
  const preview = useDeletionPreview(chosen, open && deletion.isIdle);
  const held: ChosenPreview | undefined = preview.data;
  const own = held?.own.length ?? 0;
  const removal = useRemoval(open, own === 0 ? 'the sessions' : count(own, 'session'));
  const listHref = useListHref();
  const kept = held === undefined ? '' : keptWords(held, admin);
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => { if (!next && !deletion.isPending) { onClose(); deletion.reset(); } }}
      title={`Delete ${chosen.length === 1 ? 'the selected session' : 'the selected sessions'}?`}
      description={held !== undefined && own === 0 ? 'None of them can be deleted here.' : (held === undefined ? null : removal.now) ?? 'Reading what would be deleted…'}
      confirmLabel={own === 0 ? 'Delete' : `${removal.label === 'Delete' ? 'Delete' : 'Permanently delete'} ${count(own, 'session')}`}
      confirmDisabled={own === 0 || removal.now === null}
      pending={deletion.isPending}
      error={deletion.error ? 'Not every deletion could be confirmed. Try again to finish.'
        : preview.error !== null ? 'What would be deleted couldn’t be read. Close this dialog and try again.' : removal.failed ? POLICY_FAILED : null}
      onConfirm={() => {
        if (deletion.isPending || held === undefined) return;
        // Only what the person was shown goes, whatever became deletable since.
        deletion.mutate(held.own, { onSuccess: (answer) => {
          onDeleted({ ...answer, shared: answer.shared + held.shared, absent: answer.absent + held.absent });
          deletion.reset();
        } });
      }}
    >
      {own > 0 && <Impact sessions={own} contents={held!.contents} spores={<Link to={listHref(KNOWLEDGE_SUFFIX)}>See the spores</Link>} />}
      {kept !== '' && <p className="t-small text-ink-2" data-delete-kept="">{kept}</p>}
    </ConfirmDialog>
  );
}
