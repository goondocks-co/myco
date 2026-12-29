import { useState } from 'react';
import { Button, ErrorState, ReadState } from '../../../design';
import { useMembers } from '../../../hooks/use-access';
import { useMe } from '../../../hooks/use-me';
import { useProjects } from '../../../hooks/use-projects';
import { isArchived } from '../../../lib/api';
import { PROJECT_SETTINGS_ANCHORS } from '../../../routes/nav';
import { AddRow, AdminSection, ListRow, RowCard } from '../AdminFrame';
import { useMemberNames } from '../members';
import type { MembershipRow } from '../wire';
import { AddToProjectDialog } from '../people/AddToProjectDialog';
import { EndMembershipDialog } from '../people/EndMembershipDialog';
import { InviteDialog } from '../people/InviteDialog';
import { addedWords, isPlaced, useMemberships, usePlacement } from '../people/placement';

/** The people in one project: how and when each was added, taking one out, and adding another. Nothing is shown while people wait to be placed. */
export function People({ projectId }: { projectId: string }) {
  const placement = usePlacement();
  if (placement.isError) return <ErrorState error={placement.error} onRetry={() => void placement.refetch()} />;
  return isPlaced(placement.data) ? <InProject projectId={projectId} /> : null;
}

function InProject({ projectId }: { projectId: string }) {
  const people = useMemberships({ projectId });
  const members = useMembers();
  const nameOf = useMemberNames();
  const project = useProjects().data?.projects.find((held) => held.projectId === projectId);
  const archived = project !== undefined && isArchived(project);
  const viewerId = useMe().data?.member?.id;
  const [adding, setAdding] = useState(false);
  const [ending, setEnding] = useState<MembershipRow | null>(null);
  const [inviting, setInviting] = useState(false);
  return (
    <AdminSection id={PROJECT_SETTINGS_ANCHORS.people} title="People" description="Who is in this project, and how each came to be in it. People outside it can’t see it, except admins.">
      <RowCard label="People">
        <ReadState data={members.data === undefined ? undefined : people.data} pending={people.isPending || members.isPending} error={people.error ?? members.error} onRetry={() => { void people.refetch(); void members.refetch(); }} label="the people in this project">
          {({ rows }) => rows.length === 0 ? <p className="px-s4 py-s4 t-small text-muted">Nobody is in this project yet.</p> : rows.map((row) => (
            <ListRow key={row.memberId} data="project-person" name={nameOf(row.memberId) ?? 'A teammate'}
              line={`${addedWords(row, nameOf, Date.now())}${row.memberRevokedAt === null ? '' : ' · removed from this server'}`}>
              {row.memberRevokedAt === null && <Button aria-label={row.memberId === viewerId ? 'Leave this project' : `Remove ${nameOf(row.memberId) ?? 'this teammate'}`} onClick={() => setEnding(row)}>{row.memberId === viewerId ? 'Leave' : 'Remove'}</Button>}
            </ListRow>
          ))}
        </ReadState>
        <AddRow words={archived ? 'Unarchive this project to add people.' : 'An admin can add anyone who is on this server, or invite someone who is not.'}>
          <Button className="mr-s2" disabled={archived} onClick={() => setInviting(true)}>Invite someone new</Button>
          <Button variant="primary" disabled={archived} onClick={() => setAdding(true)}>Add a person</Button>
        </AddRow>
      </RowCard>
      <EndMembershipDialog membership={ending} onClose={() => setEnding(null)} />
      <InviteDialog target={inviting ? { kind: 'invite', projectId } : null} onClose={() => setInviting(false)} people={[]} />
      <AddToProjectDialog target={adding ? { projectId } : null} onClose={() => setAdding(false)} />
    </AdminSection>
  );
}
