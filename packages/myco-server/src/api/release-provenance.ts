import { dashboardPolicies } from '../auth/http-authorization.js';
import { projectCommand, projectRead } from '../auth/operation-handler.js';
import {
  releaseProvenance, ReleaseProvenanceConflictError, ReleaseProvenanceInputError, type ReleaseProvenanceWrite,
} from '../core/release-provenance.js';
import { badRequest, ok } from './scope.js';

/** Fields release tracking no longer stores, each refused by name rather than ignored. */
const REMOVED_FIELDS = ['credential', 'githubRepo'] as const;

export const handleReleaseProvenance = projectRead(dashboardPolicies.projectConnections, () => undefined,
  ({ db, key }) => async () => ({ releaseProvenance: await releaseProvenance(db).describe(key.projectId) }));

export const handleSaveReleaseProvenance = projectCommand('saveReleaseTracking', ({ fields }, projectId) => {
  const { revision, enabled, productionRefs, integrationRefs, packageMap, includeUnknown, maxLookups } = fields;
  if (!(revision === null || typeof revision === 'string')) return badRequest('The current revision is required.');
  const removed = REMOVED_FIELDS.find(field => field in fields);
  if (removed !== undefined) {
    return badRequest(`Nothing was saved: \`${removed}\` is no longer accepted. Release tracking reads the Project’s connected repository; connect it with PUT /api/projects/${projectId}/repository, then save release tracking without \`${removed}\`.`);
  }
  return { revision, enabled, productionRefs, integrationRefs, packageMap, includeUnknown, maxLookups } as ReleaseProvenanceWrite;
}, saved => ok({ releaseProvenance: saved }), {
  refuse(error) {
    if (error instanceof ReleaseProvenanceInputError) return badRequest(error.message);
    if (error instanceof ReleaseProvenanceConflictError) return Response.json({ error: 'conflict', reason: error.message }, { status: 409 });
    throw error;
  },
});

export const handleRequestReleaseCheck = projectCommand('requestReleaseCheck', () => undefined, view => view === null
  ? Response.json({ error: 'not_enabled', reason: 'Turn on release tracking before checking.' }, { status: 409 })
  : ok({ requested: true, releaseProvenance: view }));
