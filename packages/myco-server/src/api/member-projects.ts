/**
 * A member's own view of the Deployment's projects, over the CLI credential (#1499).
 *
 * `myco member join`, run inside a repository, connects that folder to a project on the member's Deployment: it lists
 * the projects to pick one, or creates one named for the folder. Both are credential-scoped member routes, answered to
 * any live member.
 *
 * Creating a project is not new authority. A member's capture already creates the project its header names the first
 * time the Deployment sees it (`ingest/projects.ts` `resolveProject`), under the same `MAX_PROJECTS` ceiling; this
 * route makes that creation explicit and named, so the dashboard shows the project before its first session.
 * Renaming, archiving and every other change to a project stay with an admin on the dashboard.
 */
import type { RelationalStore, ServerEnv } from '../core/adapters.js';
import type { CredentialContext } from '../context.js';
import { emptyBodyRoute } from '../auth/members.js';
import { MAX_PROJECTS } from '../constants.js';
import {
  HELD_STATES,
  type HeldState,
  MAX_REMOTE_CHARS,
  normalizeRemote,
} from '@goondocks/myco-shared/member-protocol';
import { admitProject, PROJECT_NAME_MAX } from '../db/storage/projects.js';
import { projectForRemote, resolveRepository } from '../core/remotes.js';
import { connectedRoot, connectMachineRoot, disconnectMachineRoot, restoreMachineRoot } from '../core/machine-settings.js';
import { ROOT_KEY } from '../core/settings.js';
import { isUncapturedReason, type UncapturedReason } from '@goondocks/myco-shared/member-protocol';
import { commit } from '../db/index.js';
import { clearUncaptured, heldUncaptured, recordUncaptured } from '../db/sessions/uncaptured-reports.js';
import { listVisibleProjects, ok, parseJsonObject } from './scope.js';
import { emit } from '../telemetry.js';
import { connectByRemote, githubFullName } from '../core/github-app-connect.js';
import { GitHubAccessRefused, githubAppConfigured } from '../core/github-app.js';

/** A fresh project id in the `proj_<32 hex>` form every project a machine has named uses. */
const freshProjectId = (): string => `proj_${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')}`;

/** `POST /members/projects/list`: every project that accepts capture, newest activity first, with its session count. */
export const handleMemberProjectList = emptyBodyRoute(async (env: ServerEnv, ctx: CredentialContext) => {
  const projects = await listVisibleProjects(env.db, { id: ctx.memberId });
  return ok({ persisted: true, projects: projects.map((p) => ({ projectId: p.projectId, name: p.name, sessionCount: p.sessionCount, lastActivityAt: p.lastActivityAt })) });
});

/** Look up a canonical remote's binding among the Projects that accept this member's capture. */
export async function handleMemberProjectByRemote(env: ServerEnv, ctx: CredentialContext): Promise<Response> {
  const remote = parseJsonObject(ctx.body)?.remote;
  if (typeof remote !== 'string' || remote.length === 0 || remote.length > MAX_REMOTE_CHARS) {
    return ok({ persisted: false, code: 'invalid_field', reason: `remote must be a nonempty canonical remote of at most ${MAX_REMOTE_CHARS} characters` });
  }
  const projectId = await projectForRemote(env.db, remote);
  const project = projectId === null ? undefined : (await listVisibleProjects(env.db, { id: ctx.memberId })).find(p => p.projectId === projectId);
  return ok({ persisted: true, project: project === undefined ? null : { projectId: project.projectId, name: project.name } });
}

/**
 * `POST /members/projects` with `{ name }`: create a project for the member to connect a folder to, under the same
 * ceiling capture creates projects under. Answers the new project's id; a Deployment at its ceiling creates nothing and
 * says so.
 */
export async function handleCreateMemberProject(env: ServerEnv, ctx: CredentialContext): Promise<Response> {
  const body = parseJsonObject(ctx.body);
  const name = typeof body?.name === 'string' ? body.name : '';
  const projectId = freshProjectId();
  const result = await admitProject(env.db, { projectId, name, now: ctx.now }, { kind: 'member', memberId: ctx.memberId });
  if (!result.resolved && result.reason === 'invalid_field') return ok({ persisted: false, code: result.reason, reason: `name is required, at most ${PROJECT_NAME_MAX} characters` });
  if (!result.resolved && result.reason === 'auto_create_off') return ok({ persisted: false, code: result.reason, reason: 'this server creates projects only on the dashboard; an admin connects this repository' });
  if (!result.resolved) return ok({ persisted: false, code: 'refused', reason: `this server already holds ${MAX_PROJECTS} projects; an admin can archive one from the dashboard` });
  return ok({ persisted: true, projectId, name: result.name });
}

/** The longest folder name a repository is reported under. */
const LABEL_MAX = 128;
/** A folder name: no path separator and no control character. */
const LABEL = /^[^/\\\p{Cc}]{1,128}$/u;

/** A repository as a member's machine names it: its key, its folder name, and its remote where it has one. */
/** The most sessions one report counts. */
const SESSIONS_MAX = 10_000;

/**
 * A repository as a member's machine names it: its key, its folder name, and its remote where it has one; and, from a
 * machine that says so, what it holds of the repository's capture and how many sessions met it after its last report.
 * A machine that says neither holds the capture and counts one session.
 */
function repositoryOf(body: Record<string, unknown> | null): { rootKey: string; label: string; remote: string | null; held: HeldState; sessions: number } | string {
  const rootKey = typeof body?.rootKey === 'string' ? body.rootKey : '';
  if (!ROOT_KEY.test(rootKey)) return 'rootKey must be a repository key';
  const label = typeof body?.label === 'string' ? body.label.trim() : '';
  if (label.length === 0 || label.length > LABEL_MAX || !LABEL.test(label)) return `label must be a folder name of at most ${LABEL_MAX} characters`;
  if (body?.remote !== undefined && (typeof body.remote !== 'string' || body.remote.length > MAX_REMOTE_CHARS)) return `remote must be at most ${MAX_REMOTE_CHARS} characters`;
  const held = body?.held ?? 'held';
  if (!(HELD_STATES as readonly unknown[]).includes(held)) return 'held must be held, full or expired';
  const sessions = body?.sessions ?? 1;
  if (typeof sessions !== 'number' || !Number.isInteger(sessions) || sessions < 0 || sessions > SESSIONS_MAX) return `sessions must be a whole number from 0 to ${SESSIONS_MAX}`;
  return { rootKey, label, remote: typeof body?.remote === 'string' ? body.remote : null, held: held as HeldState, sessions };
}

/** What `POST /members/projects/resolve` answers. */
type RepositoryAnswer =
  | { persisted: true; projectId: string; name: string; created: boolean }
  | { persisted: false; code: UncapturedReason | 'invalid_field'; reason: string };

/**
 * `POST /members/projects/resolve` with `{ rootKey, label, remote? }`: the project a repository on the member's machine
 * joins. A repository the machine is told to connect joins what it is told; any other joins the project its remote
 * names, or one created for it under its folder name while this Deployment lets machines create projects. A repository
 * with no remote joins only when it is told to. A repository that joins is no longer reported; one that cannot is
 * reported for "Needs you", with why.
 */
export async function handleResolveMemberProject(env: ServerEnv, ctx: CredentialContext): Promise<Response> {
  const repository = repositoryOf(parseJsonObject(ctx.body));
  if (typeof repository === 'string') return ok({ persisted: false, code: 'invalid_field', reason: repository } satisfies RepositoryAnswer);
  const { rootKey, label } = repository;
  const miss = async (reason: UncapturedReason, detail: string): Promise<Response> => {
    await commit(env.db, recordUncaptured({ machineId: ctx.machineId, memberId: ctx.memberId, rootKey, label, remote, reason, held: repository.held, sessions: repository.sessions, now: ctx.now }));
    return ok({ persisted: false, code: reason, reason: detail } satisfies RepositoryAnswer);
  };
  const remote = repository.remote === null ? null : normalizeRemote(repository.remote);
  const told = await connectedRoot(env.db, ctx.machineId, rootKey);
  if (told !== null && told !== '') {
    const [project] = (await listVisibleProjects(env.db, { id: ctx.memberId })).filter((p) => p.projectId === told);
    if (project === undefined) return miss('archived', 'the project this repository was connected to no longer accepts capture');
    await commit(env.db, clearUncaptured(ctx.machineId, rootKey));
    return ok({ persisted: true, projectId: project.projectId, name: project.name, created: false } satisfies RepositoryAnswer);
  }
  if (remote === null && told === null) return miss('no_remote', 'a repository with no remote joins only when it is connected from "Needs you"');
  const resolved = await resolveRepository(env.db, {
    remote, name: label, allowCreate: true, projectId: freshProjectId(), now: ctx.now, maxProjects: MAX_PROJECTS,
  }, { kind: 'member', memberId: ctx.memberId });
  if (!resolved.resolved) {
    const detail = resolved.reason === 'auto_create_off' ? 'this server creates projects only on the dashboard; an admin connects this repository'
      : resolved.reason === 'archived' ? 'the project this repository belongs to is archived'
      : `this server already holds ${MAX_PROJECTS} projects; an admin can archive one from the dashboard`;
    return miss(resolved.reason, detail);
  }
  // A repository with no remote keeps the project it is given, so its next resolve joins the same one.
  if (remote === null) {
    const written = await connectMachineRoot(env.db, ctx.machineId, rootKey, resolved.projectId, ctx.memberId, ctx.now);
    if (!written.applied) return Response.json({ persisted: false, code: written.reason, reason: written.detail ?? 'the connections changed; retry the edit' }, { status: written.reason === 'conflict' ? 409 : 400 });
  }
  await commit(env.db, clearUncaptured(ctx.machineId, rootKey));
  if (resolved.created && remote !== null && githubFullName(remote) !== null && githubAppConfigured(env)) connectWhenReadable(env, resolved.projectId, resolved.name, ctx.now);
  return ok({ persisted: true, projectId: resolved.projectId, name: resolved.name, created: resolved.created } satisfies RepositoryAnswer);
}

/**
 * A Project that first appears connects to the repository its remote names once the answer is sent. When GitHub
 * refuses or cannot be asked, nothing is connected; the Project's Settings → Repository reads and says why.
 */
function connectWhenReadable(env: ServerEnv, projectId: string, name: string, now: number): void {
  env.afterResponse(async () => {
    try { await connectByRemote(env, now, { projectId, name }); }
    catch (error) { emit({ kind: 'github_remote_connect_failed', projectId, failure: error instanceof GitHubAccessRefused ? error.failure : 'error' }); }
  });
}

/**
 * `POST /members/uncaptured` with `{ rootKey, label, remote?, reason }`: a repository the member's machine met and will
 * not join on its own, for "Needs you": outside the folders it captures, or with no remote.
 */
export async function handleReportUncaptured(env: ServerEnv, ctx: CredentialContext): Promise<Response> {
  const body = parseJsonObject(ctx.body);
  const repository = repositoryOf(body);
  if (typeof repository === 'string') return ok({ persisted: false, code: 'invalid_field', reason: repository });
  const reason = body?.reason;
  if (!isUncapturedReason(reason) || (reason !== 'outside_folders' && reason !== 'no_remote')) {
    return ok({ persisted: false, code: 'invalid_field', reason: 'reason must be outside_folders or no_remote' });
  }
  const remote = repository.remote === null ? null : normalizeRemote(repository.remote);
  const [written] = await commit(env.db, recordUncaptured({ machineId: ctx.machineId, memberId: ctx.memberId, rootKey: repository.rootKey, label: repository.label, remote, reason, held: repository.held, sessions: repository.sessions, now: ctx.now }));
  return ok({ persisted: written.results.length > 0 });
}

/**
 * `POST /members/uncaptured/state` with `{ rootKey, state }`: what became of a repository the machine reported.
 * `connected` forgets it, as a `myco member join` there connected it; `left` forgets it and stops telling the machine
 * to connect it, as `myco member leave` opted it out; `full` and `expired` record that the machine no longer holds its
 * capture; `quiet` and `withdrawn` forget it, and are accepted
 * (`persisted: true`, with `changed` saying whether a report was waiting) even when none was. Otherwise a repository the
 * machine never reported changes nothing.
 */
export async function handleUncapturedState(env: ServerEnv, ctx: CredentialContext): Promise<Response> {
  const body = parseJsonObject(ctx.body);
  const rootKey = typeof body?.rootKey === 'string' ? body.rootKey : '';
  if (!ROOT_KEY.test(rootKey)) return ok({ persisted: false, code: 'invalid_field', reason: 'rootKey must be a repository key' });
  const state = body?.state;
  if (state !== 'connected' && state !== 'left' && state !== 'quiet' && state !== 'withdrawn' && state !== 'full' && state !== 'expired') {
    return ok({ persisted: false, code: 'invalid_field', reason: 'state must be connected, left, quiet, withdrawn, full or expired' });
  }
  if (state === 'left') {
    // Left on the machine: nothing is asked of "Needs you", and the machine is no longer told to connect it.
    const untold = await disconnectMachineRoot(env.db, ctx.machineId, rootKey, ctx.memberId, ctx.now);
    if (!untold.applied) return Response.json({ persisted: false, code: untold.reason, reason: untold.detail ?? 'the connections changed; retry the edit' }, { status: untold.reason === 'conflict' ? 409 : 400 });
    const [cleared] = await commit(env.db, clearUncaptured(ctx.machineId, rootKey));
    return ok({ persisted: cleared.results.length > 0 || untold.changed });
  }
  if (state === 'quiet' || state === 'withdrawn') {
    // Accepted whether or not a report was waiting: a report cleared already (dismissed, pruned) is forgotten all the same.
    const [cleared] = await commit(env.db, clearUncaptured(ctx.machineId, rootKey));
    return ok({ persisted: true, changed: cleared.results.length > 0 });
  }
  const [written] = await commit(env.db, state === 'connected' ? clearUncaptured(ctx.machineId, rootKey) : heldUncaptured(ctx.machineId, rootKey, state));
  // Connected, it is no longer dismissed: should it ever stop being captured, "Needs you" asks about it again.
  const restored = state === 'connected' ? await restoreMachineRoot(env.db, ctx.machineId, rootKey, ctx.memberId, ctx.now) : null;
  return ok({ persisted: written.results.length > 0 || (restored?.applied === true && restored.changed) });
}
