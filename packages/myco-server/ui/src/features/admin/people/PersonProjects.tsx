import { Button, Dialog, DialogContent, DialogFooter, EmptyState, ItemLink, ReadState } from '../../../design';
import { useMe } from '../../../hooks/use-me';
import { projectPath } from '../../../routes/nav';
import { useMemberNames } from '../members';
import type { MemberRow, MembershipRow } from '../wire';
import { addedWords, projectsSentence, projectWords, useMemberships } from './placement';

/** Each project a person is in, and how they came to be in it, with a way out of it where `onRemove` is given. */
export function ProjectRows({ rows, label, onRemove }: { rows: readonly MembershipRow[]; label: string; onRemove?: (row: MembershipRow) => void }) {
  const nameOf = useMemberNames();
  const viewerId = useMe().data?.member?.id;
  return (
    <ul aria-label={label} className="flex flex-col gap-s2">
      {rows.map((row) => (
        <li key={row.projectId} className="flex items-start justify-between gap-s3 t-small">
          <div className="flex min-w-0 flex-col">
            <ItemLink to={projectPath(row.projectId)} lines={1} className="text-ink-2">{projectWords(row)}</ItemLink>
            <span className="text-muted">{addedWords(row, nameOf, Date.now())}</span>
          </div>
          {onRemove !== undefined && <Button size="sm" aria-label={`${row.memberId === viewerId ? 'Leave' : 'Remove from'} ${row.projectName ?? 'this project'}`} onClick={() => onRemove(row)}>{row.memberId === viewerId ? 'Leave' : 'Remove'}</Button>}
        </li>
      ))}
    </ul>
  );
}

/** One person's projects, from their menu, with the way out of each and the way to add them to another. */
export function PersonProjectsDialog({ member, name, onClose, onAdd, onRemove }: { member: MemberRow | null; name: string; onClose: () => void; onAdd: (memberId: string) => void; onRemove: (row: MembershipRow) => void }) {
  const projects = useMemberships(member === null ? null : { memberId: member.id });
  return (
    <Dialog open={member !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      {member !== null && (
        <DialogContent title={`${name}: projects`} description="The projects this person is in, and how each began.">
          <ReadState data={projects.data} pending={projects.isPending} error={projects.error} onRetry={() => void projects.refetch()} label="their projects">
            {({ rows }) => rows.length === 0 ? <EmptyState title="In no project yet." className="py-0" /> : <ProjectRows rows={rows} label="Projects" onRemove={onRemove} />}
          </ReadState>
          <DialogFooter>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            <Button variant="primary" onClick={() => onAdd(member.id)}>Add to a project</Button>
          </DialogFooter>
        </DialogContent>
      )}
    </Dialog>
  );
}

/** A person's projects in one line of a confirmation, or that they could not be read. */
export function ProjectsLine({ memberId, lead, none, then }: { memberId: string; lead: string; none: string; then?: string }) {
  const projects = useMemberships({ memberId });
  return (
    <p className="t-small text-ink-2">
      {projects.data !== undefined ? projectsSentence(projects.data.rows, lead, none, then) : projects.isError ? 'Couldn’t read which projects they are in.' : 'Reading which projects they are in…'}
    </p>
  );
}
