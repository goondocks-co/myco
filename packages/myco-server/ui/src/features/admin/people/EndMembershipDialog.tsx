import { ConfirmDialog, Link } from '../../../design';
import { exitRefusalText, useAccessActions, useMembers } from '../../../hooks/use-access';
import { useIsAdmin, useMe } from '../../../hooks/use-me';
import { projectPath, SESSIONS_SUFFIX } from '../../../routes/nav';
import type { MemberRow, MembershipRow } from '../wire';
import { useMemberNames } from '../members';

/** What ending a membership means, to the person themselves or to whoever takes them out. An admin keeps seeing the project. */
function endingWords({ own, admin, archived }: { own: boolean; admin: boolean; archived: boolean }): string {
  const [they, their] = own ? ['You', 'Your'] : ['They', 'Their'];
  return [
    admin
      ? `${own ? 'You are' : 'They are'} an admin, so ${they.toLowerCase()} still see this project.${archived ? '' : ` ${their} machines can still send to it, except sandboxes signed in to it. To stop a machine, run myco member leave in the project’s folder on it.`}`
      : `${they} stop seeing this project at once.${archived ? '' : ` ${their} machines stop sending to it, and what they have not sent stays on them.`}`,
    `What ${they.toLowerCase()} already sent stays in the project.`,
    `An admin can add ${own ? 'you' : 'them'} again${archived ? ' once the project is unarchived' : ''}.`,
  ].join(' ');
}

/** Takes a person out of a project, or, on the viewer's own row, leaves it. A refusal stays in the dialog. */
export function EndMembershipDialog({ membership, onClose }: { membership: MembershipRow | null; onClose: () => void }) {
  const { endMembership: end } = useAccessActions();
  const viewer = useMe().data?.member;
  const viewerAdmin = useIsAdmin();
  const members = useMembers().data?.members as readonly MemberRow[] | undefined;
  const nameOf = useMemberNames();
  const own = membership !== null && membership.memberId === viewer?.id;
  const admin = own ? viewerAdmin : members?.find((member) => member.id === membership?.memberId)?.role === 'admin';
  const project = membership?.projectName ?? 'this project';
  return (
    <ConfirmDialog
      open={membership !== null}
      onOpenChange={(open) => { if (!open) { onClose(); end.reset(); } }}
      title={own ? `Leave ${project}?` : `Remove ${nameOf(membership?.memberId) ?? 'this teammate'} from ${project}?`}
      description={membership === null ? null : endingWords({ own, admin, archived: membership.projectArchivedAt !== null })}
      confirmLabel={own ? 'Leave project' : 'Remove from project'}
      pending={end.isPending}
      error={end.error === null ? null : exitRefusalText(end.error)}
      onConfirm={() => { if (membership !== null) end.mutate({ membership, own }, { onSuccess: onClose }); }}
    >
      {own && membership !== null && (
        <p className="t-small text-ink-2">
          {admin ? 'As an admin you can still delete your sessions there afterwards.' : <>To delete sessions that are only yours, <Link to={projectPath(membership.projectId, SESSIONS_SUFFIX)} onClick={onClose}>do that first</Link>. Once you have left, you can’t.</>}
        </p>
      )}
    </ConfirmDialog>
  );
}
