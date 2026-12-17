import { useState } from 'react';
import { Button } from '../../../design';
import { RenameProjectDialog } from './RenameProjectDialog';
import { useGrants } from './access-keys';
import { AccessKeys } from './AccessKeys';
import { Capabilities } from './Capabilities';
import { People } from './People';
import { ReleaseTracking } from './ReleaseTracking';
import { Repository } from './Repository';
import { useReleaseProvenance } from '../../../hooks/use-release-provenance';
import { useCapabilities, useRepository } from '../../../hooks/use-settings';
import { usePlacement } from '../people/placement';
import { AdminPage, useAnchorScroll } from '../AdminFrame';

/**
 * `/p/:project/settings`: who is in one project, what Myco does there, the repository its
 * code tasks read, the keys agents outside this server read it with, and
 * release tracking. A link to one part (`#access-keys`) lands there once every
 * part above it has been read.
 */
export function ProjectSettingsPage({ projectId, projectName }: { projectId: string; projectName: string | null }) {
  const [renaming, setRenaming] = useState(false);
  const placement = usePlacement();
  const settled = [placement, useCapabilities(projectId), useRepository(projectId), useGrants(projectId), useReleaseProvenance(projectId)].every((q) => !q.isPending);
  useAnchorScroll(settled);
  return (
    <AdminPage
      name="project-settings"
      scope="project"
      title="Project settings"
      actions={<Button size="sm" disabled={projectName === null} onClick={() => setRenaming(true)}>Rename project</Button>}
      lede={`How Myco works in ${projectName ?? 'this project'}: what it does there, the repository it reads, ${placement.data?.phase === 'complete' ? 'who is in it, ' : ''}who outside this server may read it, and whether its work has shipped.`}
    >
      <RenameProjectDialog
        project={renaming && projectName !== null ? { projectId, name: projectName } : null}
        onClose={() => setRenaming(false)}
      />
      <People projectId={projectId} />
      <Capabilities projectId={projectId} />
      <Repository projectId={projectId} />
      <AccessKeys projectId={projectId} />
      <ReleaseTracking projectId={projectId} />
    </AdminPage>
  );
}
