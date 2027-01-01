import { resolveMachineSetting, type EnclosingFolder } from '@goondocks/myco-shared/member-protocol';
import { parseJsonObject } from '../api/scope.js';
import type { Placement } from '../core/repository-placement.js';
import type { AuthorizationSnapshot } from '../db/auth/authorization.js';
import type { Selectors } from './operation-input.js';

/** What the snapshot says of the repository a request names, each fact under its own name. Null where it names none. */
export function placementOf(snapshot: AuthorizationSnapshot, { root, selection, projectId }: Selectors): Placement | null {
  if (root === undefined) return null;
  const { rootDocuments: documents, reportedRoot: reported, remoteHolder, projects, mayCreateProjects: mayCreate } = snapshot;
  const { machine: machineId, root: rootKey } = root;
  const document = parseJsonObject(documents?.get('capture.connect_roots') ?? '');
  const stored = document && Object.hasOwn(document, rootKey) ? document[rootKey] : undefined;
  const told = (resolveMachineSetting('capture.connect_roots', document).effective as Record<string, string>)[rootKey] ?? null;
  const admitted = (id: string) => {
    const project = projects.find(row => row.projectId === id);
    return project ? { projectId: id, archived: project.archivedAt !== null } : null;
  };
  // A request naming a Project comes first. A machine naming none has the one it is told.
  const requested = projectId ?? ((selection?.directive ? told : null) || null);
  return Object.freeze({
    machineId, rootKey, documents, told, mayCreate,
    remote: selection?.directive ? selection.remote ?? null : null,
    entry: typeof stored === 'string' ? stored : null,
    reported: reported && Object.freeze({ label: reported.label, remote: reported.remote, folderGone: reported.reason === 'folder_gone',
      folders: reported.folders === null ? [] : JSON.parse(reported.folders) as EnclosingFolder[] }),
    holder: remoteHolder === null ? null : admitted(remoteHolder) ?? { projectId: null, archived: false },
    requested: requested === null ? null : admitted(requested),
    named: requested,
  });
}
