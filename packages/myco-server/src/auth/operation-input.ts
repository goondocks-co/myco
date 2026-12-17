import type { Refusal } from '@goondocks/myco-shared/contract';
import { MAX_REMOTE_CHARS, PROJECT_ID_PATTERN, isProjectId, normalizeRemote, vocabulary } from '@goondocks/myco-shared/member-protocol';
import type { AuthorizationDeclaration } from './policy.js';
import type { AuthorizationQuery } from '../db/auth/authorization.js';
import type { ProjectSelection } from '../db/auth/visibility.js';
import { HARNESS_MEMBER_ID, MEMBER_ID } from '../constants.js';
import { admissionForTask, isCurationPreview } from '../core/task-catalogue.js';
import { isWriteOp, PROJECT_PIVOT, type AnyTool } from '../core/tool-catalogue.js';
import type { RunControlName } from '../core/run-controls.js';
import { MAX_NAMED_PROJECTS } from '../read/scope.js';
import { startableByHand } from '../read/task-descriptions.js';

export const denial = vocabulary('malformed', 'no_selector', 'write_target', 'no_project', 'lookup_miss', 'not_found',
  'ended', 'unserved', 'not_admin', 'fresh_needs_admin', 'not_owner', 'owner_pending', 'member_revoked',
  'not_claimant', 'spore_import', 'bootstrap', 'credential_edit', 'no_run', 'run_scope', 'project_archived', 'runner_removed');
export type Denial = Refusal<keyof typeof denial.key> & { removedAt?: number | null };
export const deny = (code: Denial['code'], message: string = code): Denial =>
  ({ kind: 'refused', code, message: code === 'no_project' ? 'Project not found' : message });

export type Principal =
  | { kind: 'member'; memberId: string; githubId?: string; tokenId?: string; machineId?: string; lapsed?: boolean }
  | { kind: 'run'; tokenId: string; runId?: string; attempt?: number; task?: string | null; dryRun?: boolean; released?: boolean }
  | { kind: 'grant'; grantId: string; projectId: string }
  | { kind: 'runner'; runnerId: string; credentialId: string; expiry: 'live' | 'lapsed' }
  | { kind: 'telemetry'; keyId: string }
  | { kind: 'public' | 'runner-registration' | 'account' | 'enrollment' };

export interface AdmittedInput {
  body?: Record<string, unknown>;
  params?: Record<string, string>;
  query?: URLSearchParams;
  projectId?: string;
  tool?: { name: AnyTool; op: string };
  capture?: boolean;
  rawKind?: 'blob' | 'event' | 'transcript';
}

export interface Selectors {
  body: Record<string, unknown>;
  params: Record<string, string>;
  machineId: string;
  tokenId: string;
  memberId: string;
  projectId?: string;
  requestedNewId?: string;
  selection?: ProjectSelection;
  /** The repository a request places, on the machine the decision resolves. */
  root?: { machine: string; root: string };
  control?: RunControlName;
  /** The run a worker route names, and the attempt beside it as sent. */
  run?: { projectId: string; runId: string; attemptId?: string };
  tool?: AdmittedInput['tool'];
  capture?: boolean;
  register?: boolean;
}

const RUN_ID_SHAPE = /^[A-Za-z0-9._-]{1,128}$/;
function namedWorkerRun(value: Record<string, unknown>): Selectors['run'] {
  const projectId = typeof value.projectId === 'string' && PROJECT_ID_PATTERN.test(value.projectId) ? value.projectId : null;
  const runId = typeof value.runId === 'string' && RUN_ID_SHAPE.test(value.runId) ? value.runId : null;
  return projectId === null || runId === null ? undefined : { projectId, runId, ...(typeof value.attemptId === 'string' ? { attemptId: value.attemptId } : {}) };
}

export function selectorsOf(declaration: AuthorizationDeclaration, principal: Principal, input: AdmittedInput): Selectors | Denial {
  const { source, resolver } = declaration;
  const { params = {}, body = {}, query, tool, projectId } = input;
  const member = principal.kind === 'member' ? principal : undefined;
  const selectors: Selectors = {
    params, body, tool, capture: input.capture,
    machineId: params.machineId ?? member?.machineId ?? '',
    tokenId: params.id ?? member?.tokenId ?? '',
    memberId: resolver === 'enrollment' ? (typeof body.memberId === 'string' && MEMBER_ID.test(body.memberId) ? body.memberId : '')
      : params.memberId ?? member?.memberId ?? '',
  };
  const one = (id: string, remote?: string | null): Selectors => ({
    ...selectors, projectId: id, selection: { ids: [id], remote,
      runId: principal.kind === 'run' ? principal.runId : undefined,
      blob: resolver === 'raw' && input.rawKind === 'blob' ? params.key : undefined,
      cancel: resolver === 'run' ? params.runId : undefined },
  });
  const tenancy = () => {
    const argument = body[PROJECT_PIVOT];
    const explicit = typeof argument === 'string' && argument.length > 0 ? argument : undefined;
    if (member && tool && isWriteOp(tool.name, tool.op) && !explicit) return deny('write_target');
    const name = explicit ?? projectId;
    return name === undefined ? deny('no_selector') : one(name, normalizeRemote(name));
  };
  switch (source.kind) {
    case 'path':
      if (source.parameter === 'keyId') return params.keyId ? selectors : deny('not_found');
      return params.projectId === undefined ? deny('no_project') : one(params.projectId);
    case 'header':
      selectors.register = source.operation === 'register';
      return projectId === undefined ? deny('no_selector') : one(projectId);
    case 'body': {
      if (source.operation === 'lookup') {
        const remote = body.remote;
        if (typeof remote !== 'string' || !remote || remote.length > MAX_REMOTE_CHARS) return selectors;
        return { ...selectors, selection: { ids: [], remote } };
      }
      if (source.operation === 'dispatch') return typeof body.projectId === 'string' && PROJECT_ID_PATTERN.test(body.projectId)
        ? one(body.projectId) : deny('malformed', 'the project is not on this server');
      if (body.projectId === undefined) return selectors;
      return typeof body.projectId === 'string' && isProjectId(body.projectId) ? one(body.projectId)
        : deny('malformed', 'projectId must match the project-id grammar');
    }
    case 'query':
    case 'set': {
      if (source.kind === 'set' && source.selector === 'mine') return selectors;
      const ids = [...new Set(query?.getAll('project').filter(Boolean))];
      if (ids.length > MAX_NAMED_PROJECTS) return deny('malformed', `project names at most ${MAX_NAMED_PROJECTS} projects`);
      if (source.kind === 'query') {
        const task = query?.get('task');
        if (ids.length !== 1 || !task) return deny('malformed', 'Name one project and one task.');
        if (!startableByHand(task)) return deny('malformed', 'This task is not started by hand.');
        return one(ids[0]!);
      }
      if (ids.some(id => !PROJECT_ID_PATTERN.test(id))) return deny('no_project');
      return ids.length ? { ...selectors, selection: { ids } } : selectors;
    }
    case 'oneOrServer': {
      if (source.selector === 'attention') {
        const ids = query?.getAll('project') ?? [];
        if (ids.length > 1) return deny('malformed', 'name one project');
        return ids.length ? one(ids[0]!) : selectors;
      }
      if (source.selector === 'setting') return typeof body.project_id === 'string' ? one(body.project_id) : selectors;
      if (body.agent !== undefined && (body.projectId !== undefined || body.sessionId !== undefined))
        return deny('malformed', 'name an agent, or a project and a session, not both');
      return typeof body.projectId === 'string' && typeof body.sessionId === 'string' ? one(body.projectId) : selectors;
    }
    case 'server':
      if (source.selector === 'forbidProject' && (Object.hasOwn(body, 'project_id') || query?.has('project_id'))) return deny('malformed', 'a Deployment reset takes no project_id');
      return source.selector === 'requireTenancy' ? tenancy() : selectors;
    case 'self':
      if (!source.target) return params.rootKey === undefined ? selectors : { ...selectors, root: { machine: selectors.machineId, root: params.rootKey } };
      selectors.register = true;
      return projectId === undefined ? deny('no_selector') : one(projectId);
    case 'argumentThenHeader': return tenancy();
    case 'place': {
      if (source.intent === 'dashboardCreate') {
        const id = body[source.requestedNewId];
        return { ...selectors, requestedNewId: typeof id === 'string' ? id : undefined };
      }
      const machine = selectors.machineId;
      if (source.intent === 'connect') {
        const explicit = typeof body.projectId === 'string' ? body.projectId : undefined;
        const root = { machine, root: params.rootKey ?? '' };
        return { ...selectors, root, projectId: explicit, selection: { ids: explicit === undefined ? [] : [explicit], uncaptured: root } };
      }
      if (source.intent === 'machineResolve' && typeof body.rootKey === 'string') {
        const remote = typeof body.remote === 'string' ? normalizeRemote(body.remote) : null;
        const root = { machine, root: body.rootKey };
        return { ...selectors, root, selection: { ids: [], remote, directive: root } };
      }
      return selectors;
    }
    case 'heldRun': return tool ? tenancy() : { ...selectors, projectId, control: source.control };
    case 'lease': return { ...selectors, run: namedWorkerRun(body) };
    case 'none': return principal.kind === 'run' ? { ...selectors, projectId } : selectors;
    case 'runnerClaim':
    case 'own': return selectors;
  }
}

export function identityQuery(principal: Principal, now: number): AuthorizationQuery {
  switch (principal.kind) {
    case 'member': return { subjectMember: principal.memberId, liveCredential: principal.tokenId === undefined ? undefined :
      { tokenId: principal.tokenId, memberId: principal.memberId, now, lapsed: principal.lapsed } };
    case 'grant': return { grant: { id: principal.grantId, now } };
    case 'runner': return { worker: { ...principal, now } };
    case 'run': {
      const gate = principal.task && !isCurationPreview(principal.task, principal) ? admissionForTask(principal.task) : null;
      return { heldRuns: principal.tokenId, capability: gate?.kind === 'capability' ? gate.capability : undefined,
        liveCredential: { tokenId: principal.tokenId, memberId: HARNESS_MEMBER_ID, now } };
    }
    case 'account': case 'enrollment': case 'public': case 'runner-registration': case 'telemetry': return {};
  }
}

export function operationQuery(declaration: AuthorizationDeclaration, principal: Principal, selectors: Selectors, now: number): AuthorizationQuery {
  const query = identityQuery(principal, now);
  const { resolver, resource, source } = declaration;
  const { memberId, machineId, tokenId, params, selection, run } = selectors;
  query.selection = selection;
  query.root = selectors.root && { ...selectors.root, reported: selection?.directive === undefined };
  query.control = selectors.control !== undefined;
  if (resolver === 'self-enrollment' || (resolver === 'enrollment' && memberId)) query.targetMember = memberId;
  if (resolver === 'machine' || selection?.directive) query.machines = [machineId];
  if (resolver === 'credential') query.credential = tokenId;
  if (resolver === 'member') {
    query.targetMember = memberId;
    if (declaration.action === 'bootstrap') query.linkedAdminPresent = true;
  }
  if (resolver === 'runner' && !query.worker) query.runner = params.runnerId ?? '';
  if (resolver === 'deployment' && resource === 'member') query.ownership = true;
  if (source.kind === 'lease' && query.worker && run) query.lease = { worker: query.worker, projectId: run.projectId, runId: run.runId, attempt: run.attemptId };
  return query;
}
