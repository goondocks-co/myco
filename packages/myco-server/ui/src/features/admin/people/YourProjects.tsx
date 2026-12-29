import { useState } from 'react';
import { Button, ItemLink, ReadState } from '../../../design';
import { useIsAdmin } from '../../../hooks/use-me';
import { projectPath } from '../../../routes/nav';
import { AdminSection, ListRow, RowCard } from '../AdminFrame';
import { useMemberNames } from '../members';
import type { MembershipRow } from '../wire';
import { EndMembershipDialog } from './EndMembershipDialog';
import { addedWords, projectWords, useOwnMemberships } from './placement';

/** "Your projects": each project the viewer is in, how that began, and leaving it. */
export function YourProjects({ id }: { id: string }) {
  const projects = useOwnMemberships();
  const admin = useIsAdmin();
  const nameOf = useMemberNames();
  const [leaving, setLeaving] = useState<MembershipRow | null>(null);
  return (
    <AdminSection id={id} title="Your projects" description={admin ? 'The projects you are in. As an admin you see the others too.' : 'The projects you are in. You see no others.'}>
      <RowCard label="Your projects">
        <ReadState data={projects.data} pending={projects.isPending} error={projects.error} onRetry={() => void projects.refetch()} label="your projects">
          {({ rows }) => rows.length === 0 ? <p className="px-s4 py-s4 t-small text-muted">{admin ? 'You are in no project. As an admin you see every project all the same, and can add yourself under Project settings › People.' : 'You are in no project. An admin can add you to one.'}</p> : rows.map((row) => (
            <ListRow key={row.projectId} data="own-project" name={<ItemLink to={projectPath(row.projectId)} lines={1}>{projectWords(row)}</ItemLink>} line={addedWords(row, nameOf, Date.now())}>
              <Button aria-label={`Leave ${row.projectName ?? 'this project'}`} onClick={() => setLeaving(row)}>Leave</Button>
            </ListRow>
          ))}
        </ReadState>
      </RowCard>
      <EndMembershipDialog membership={leaving} onClose={() => setLeaving(null)} />
    </AdminSection>
  );
}
