import { useState } from 'react';
import { Button, Dialog, DialogContent, DialogFooter, ErrorState, LoadingState, Select } from '../../../design';
import { addRefusalText, useAccessActions, useManagedMembers } from '../../../hooks/use-access';
import { useProjects } from '../../../hooks/use-projects';
import { isArchived } from '../../../lib/api';
import { peopleOf } from '../members';
import { usePersonName } from './PeoplePage';

/** What the dialog opens with picked: a person, a project, both or neither. */
export interface AddTarget { memberId?: string; projectId?: string }

/** Adds one person to one active project. A refusal stays in the dialog, with both picks as they were. */
export function AddToProjectDialog({ target, onClose }: { target: AddTarget | null; onClose: () => void }) {
  return (
    <Dialog open={target !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      {target !== null && <AddBody target={target} onClose={onClose} />}
    </Dialog>
  );
}

function AddBody({ target, onClose }: { target: AddTarget; onClose: () => void }) {
  const members = useManagedMembers();
  const projects = useProjects();
  const nameOf = usePersonName();
  const add = useAccessActions().addToProject;
  const [picked, setPicked] = useState(target);
  const people = peopleOf(members.data?.members ?? []).filter((member) => member.revokedAt === null).map((member) => ({ value: member.id, label: nameOf(member) }));
  const active = (projects.data?.projects ?? []).filter((project) => !isArchived(project)).map((project) => ({ value: project.projectId, label: project.name }));
  const person = people.find((option) => option.value === picked.memberId);
  const project = active.find((option) => option.value === picked.projectId);
  const unread = members.isError ? members : projects.isError ? projects : null;
  return (
    <DialogContent title="Add to a project" description="Pick a person and a project. Only its people and admins can see a project. Adding someone who is already in it changes nothing.">
      {unread !== null ? <ErrorState error={unread.error} onRetry={() => void unread.refetch()} />
        : members.isPending || projects.isPending ? <LoadingState label="Reading the people and projects" count={2} /> : (
          <>
            <Select label="Person" placeholder="Pick a person" value={person?.value ?? ''} options={people} onValueChange={(memberId) => { add.reset(); setPicked({ ...picked, memberId }); }} />
            <Select label="Project" placeholder="Pick a project" value={project?.value ?? ''} options={active} onValueChange={(projectId) => { add.reset(); setPicked({ ...picked, projectId }); }} />
          </>
        )}
      {add.error !== null && <p role="alert" className="t-small text-bad">{addRefusalText(add.error)}</p>}
      <DialogFooter busy={add.isPending}>
        <Button variant="ghost" onClick={onClose}>Cancel</Button>
        <Button variant="primary" disabled={person === undefined || project === undefined} pending={add.isPending}
          onClick={() => { if (person && project) add.mutate({ memberId: person.value, projectId: project.value }, { onSuccess: onClose }); }}>Add</Button>
      </DialogFooter>
    </DialogContent>
  );
}
