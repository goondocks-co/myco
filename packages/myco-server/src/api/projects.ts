import { dashboardPolicies } from '../auth/http-authorization.js';
import { createProjectOperation, deploymentSummary, projectCommand, projectRead } from '../auth/operation-handler.js';
import { PROJECT_NAME_MAX } from '../db/storage/projects.js';
import { CREATION_REFUSED } from './member-projects.js';
import { badRequest, notFound, ok } from './scope.js';

/** `GET /api/projects`: the projects that accept capture; `?include=archived` lists the archived ones too. */
export const handleProjects = deploymentSummary('projects', ({ searchParams }) => ({ includeArchived: searchParams.get('include') === 'archived' }),
  projects => ok({ projects }));

/** `POST /api/projects/{projectId}/archive`: attributed; a second archive is refused by name. */
export const handleArchiveProject = projectCommand('archive', () => undefined, (outcome, { memberId }) => {
  if (outcome === 'absent') return notFound();
  if (outcome === 'already_archived') return Response.json({ error: outcome }, { status: 409 });
  return ok({ archived: true, archivedBy: memberId });
});

/** `POST /api/projects/{projectId}/unarchive`: capture resumes on the next request. */
export const handleUnarchiveProject = projectCommand('unarchive', () => undefined, (outcome, { projectId }) => {
  if (outcome === 'absent') return notFound();
  if (typeof outcome !== 'string') {
    const nextCall = `POST /api/projects/${projectId}/unarchive`;
    return Response.json({
      error: outcome.reason, active: outcome.active, limit: outcome.limit,
      reason: `Project was not restored: ${outcome.active} of ${outcome.limit} active Projects. Archive a Project, then call ${nextCall} again.`,
      nextCall,
    }, { status: 409 });
  }
  if (outcome === 'not_archived') return Response.json({ error: outcome }, { status: 409 });
  return ok({ archived: false });
});

/** `GET /api/projects/{projectId}/removal`: what a project still holds that keeps it from being removed, and what would stay stored. */
export const handleProjectRemoval = projectRead(dashboardPolicies.projects, () => undefined, ({ removalStanding }) => removalStanding,
  standing => standing === null ? notFound() : ok(standing));

/** `DELETE /api/projects/{projectId}`: an archived project that holds nothing goes for good; one that does is refused with what it holds. */
export const handleRemoveProject = projectCommand('remove', () => undefined, (outcome) => {
  if (outcome === 'removed') return ok({ removed: true });
  if (outcome === 'absent') return notFound();
  if (outcome === 'not_archived') return Response.json({ error: outcome, reason: 'Archive the project first.' }, { status: 409 });
  return Response.json({ error: 'not_empty', reason: 'The project still holds something. Delete or retire it, then try again.', holds: outcome }, { status: 409 });
});

/** `PATCH /api/projects/{projectId}`: a new display name, under the same grammar as creation; an archived project renames too. */
export const handleRenameProject = projectCommand('rename', ({ form, fields }) => {
  if (form !== 'object') return badRequest('body must be a JSON object');
  const name = typeof fields.name === 'string' ? fields.name.trim() : '';
  return name.length === 0 || name.length > PROJECT_NAME_MAX ? badRequest('name is required') : name;
}, (outcome, { projectId, input: name }) => outcome === 'absent' ? notFound() : ok({ projectId, name }));

/**
 * `POST /api/projects` with `{ name }`: a project with its creator in it, for any member while this Deployment lets
 * members create projects, and for an administrator always. Its id is this Deployment's to choose, and in the answer.
 */
export const handleCreateProject = createProjectOperation(({ form, fields: { name } }) => {
  if (form !== 'object') return badRequest('body must be a JSON object');
  return typeof name === 'string' ? { name, remote: null } : badRequest(CREATION_REFUSED.invalid_field);
}, (result, now) => {
  if (!('refused' in result)) return Response.json({ projectId: result.projectId, name: result.name, createdAt: now }, { status: 201 });
  switch (result.refused) {
    case 'invalid_field': return badRequest(CREATION_REFUSED.invalid_field);
    case 'auto_create_off': return Response.json({ error: result.refused, reason: 'only an admin creates projects on this server' }, { status: 403 });
    case 'refused': return Response.json({ error: 'project_limit', reason: CREATION_REFUSED.refused }, { status: 409 });
    case 'held': case 'archived': case 'used': throw new Error('A creation was refused for an address or an id it did not name');
  }
});
