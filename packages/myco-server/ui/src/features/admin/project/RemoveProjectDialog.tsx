import type { ReactNode } from 'react';
import { REMOVAL_COUNT_MAX, type ProjectRemovalStanding } from '@goondocks/myco-shared/project-removal';
import { ConfirmDialog, Link } from '../../../design';
import { refusalText } from '../../../hooks/use-access';
import { useProjectActions, useProjectRemoval } from '../../../hooks/use-projects';
import type { ProjectSummary } from '../../../lib/wire';
import { KNOWLEDGE_SUFFIX, projectPath, SESSIONS_SUFFIX, WORK_SUFFIX } from '../../../routes/nav';
import { count } from '../../today/words';

const many = (held: number, noun: string) => held > REMOVAL_COUNT_MAX ? `more than ${REMOVAL_COUNT_MAX} ${noun}s` : count(held, noun);

/** What an archived project still holds, each with where to see to it. */
function Holds({ projectId, holds, onLeave }: { projectId: string; holds: ProjectRemovalStanding; onLeave: () => void }) {
  const to = (suffix: string, words: string) => <Link to={projectPath(projectId, suffix)} onClick={onLeave}>{words}</Link>;
  const lines: [number, ReactNode][] = [
    [holds.sessions, <>{many(holds.sessions, 'session')}. {to(SESSIONS_SUFFIX, 'Delete them')}</>],
    [holds.deletions, <>{many(holds.deletions, 'session')} still being deleted. That finishes by itself.</>],
    [holds.spores, <>{many(holds.spores, 'spore')} in use. {to(KNOWLEDGE_SUFFIX, 'Retire or erase them')}</>],
    [holds.runs, <>{many(holds.runs, 'run')} waiting or still going. {to(WORK_SUFFIX, 'Cancel them')}</>],
  ];
  return (
    <ul className="flex list-disc flex-col gap-s1 pl-s5 t-small text-ink-2" aria-label="What it still holds">
      {lines.map(([held, line], at) => held > 0 && <li key={at}>{line}</li>)}
    </ul>
  );
}

/** Removes an archived project for good once it holds nothing, and says what it holds until then. */
export function RemoveProjectDialog({ project, onClose }: { project: ProjectSummary | null; onClose: () => void }) {
  const { remove } = useProjectActions();
  const removal = useProjectRemoval(project?.projectId ?? null);
  const holds = removal.data;
  const empty = holds !== undefined && holds.sessions + holds.deletions + holds.spores + holds.runs === 0;
  return (
    <ConfirmDialog
      open={project !== null}
      onOpenChange={(open) => { if (!open && !remove.isPending) { onClose(); remove.reset(); } }}
      title={`Remove ${project?.name ?? ''}?`}
      description={holds === undefined ? removal.error ? 'Nothing was removed.' : 'Reading what the project still holds…'
        : empty ? 'This can’t be undone. Nobody can open the project any more, its access keys and code map go, and its repository becomes free for another project. What a machine still holds for it is never sent.'
        : 'It can’t be removed while it holds something.'}
      confirmLabel="Remove project"
      confirmDisabled={!empty}
      pending={remove.isPending}
      error={remove.error ? refusalText(remove.error) : removal.error ? 'What the project holds couldn’t be read. Close this dialog and try again.' : null}
      onConfirm={() => {
        if (project !== null) remove.mutate(project.projectId, { onSuccess: onClose, onError: () => void removal.refetch() });
      }}
    >
      {project !== null && holds !== undefined && !empty && <Holds projectId={project.projectId} holds={holds} onLeave={onClose} />}
      {project !== null && holds !== undefined && holds.retiredSpores > 0 && (
        <p className="t-small text-ink-2">
          {many(holds.retiredSpores, 'retired spore')} would stay stored, where nobody can read or erase {holds.retiredSpores === 1 ? 'it' : 'them'} any more.{' '}
          <Link to={projectPath(project.projectId, `${KNOWLEDGE_SUFFIX}?status=all`)} onClick={onClose}>Erase any that hold something private</Link> first.
        </p>
      )}
    </ConfirmDialog>
  );
}
