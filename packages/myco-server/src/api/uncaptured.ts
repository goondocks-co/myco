import type { connectRefusal } from '@goondocks/myco-shared/vocabulary';
/**
 * Connect a repository a member's machine could not capture, from "Needs you" (#1547).
 *
 * `POST /api/uncaptured/{machineId}/{rootKey}/connect`, optionally with `{ projectId }`: the member the machine belongs
 * to tells that machine to join the repository. With a project named, the repository joins it, and its
 * remote, where it has one, is bound to it, so every other clone and worktree of it joins the same project. With none,
 * it joins the project its remote names or one created for it, which only an admin may ask of a Deployment that keeps
 * project creation with admins. Nothing is joined here: the machine joins at a hook in that repository, within minutes.
 * Another member's machine answers as an unknown one does.
 */
import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { isAdmin } from '../auth/roles.js';
import { connectMachineRoot, dismissMachineRoot, restoreMachineRoot } from '../core/machine-settings.js';
import { recordProjectRemote, remoteHolder } from '../core/remotes.js';
import { connectAfterBinding } from '../core/github-app-connect.js';
import { decodeUncapturedCursor, getUncaptured, listUncaptured, UNCAPTURED_CURSOR_REFUSAL } from '../db/sessions/uncaptured-roots.js';
import { ownMachineNames } from '../read/capture.js';
import { captureFolderRefusal, HELD_STATES, isUncapturedReason, MACHINE_SETTING_SPECS, type HeldState, type UncapturedReason } from '@goondocks/myco-shared/member-protocol';

const isHeldState = (value: string): value is HeldState => (HELD_STATES as readonly string[]).includes(value);
import { emit } from '../telemetry.js';
import { mayCreateProjects } from '../db/storage/projects.js';
import { commit } from '../db/index.js';
import { clearUncaptured } from '../db/sessions/uncaptured-reports.js';
import { badRequest, listVisibleProjects, notFound, ok, readJsonObject } from './scope.js';

/**
 * One repository a member's machine could not capture, as `GET /api/uncaptured` answers it for "Needs you": its folder
 * name, never a path; its machine, named to the member it belongs to alone; the member; and why. Connect it with
 * `POST /api/uncaptured/{machineId}/{rootKey}/connect`.
 */
export interface UncapturedRootItem {
  machineId: string;
  /** The machine's name, to the member it belongs to alone; null to anyone else, and while it has none. */
  machineName: string | null;
  member: { id: string; label: string | null };
  rootKey: string;
  label: string;
  remote: string | null;
  reason: UncapturedReason;
  misses: number;
  /** What the machine holds of the repository's capture: `held`, `full` past its cap, or `expired` with age. */
  held: HeldState;
  firstSeenAt: number;
  lastSeenAt: number;
}

/** `GET /api/uncaptured`. */
export interface UncapturedAnswer {
  items: UncapturedRootItem[];
  /** Passed back as `cursor` for the next page; null on the last. */
  cursor: string | null;
}

/**
 * `GET /api/uncaptured`: the repositories machines could not capture, the most recently missed first. An administrator
 * reads every machine's, any other member their own machines' alone.
 */
export async function handleListUncaptured(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const cursor = ctx.url.searchParams.get('cursor') ?? undefined;
  if (cursor !== undefined && decodeUncapturedCursor(cursor) === null) return badRequest(UNCAPTURED_CURSOR_REFUSAL);
  const { rows, cursor: next } = await listUncaptured(env.db, isAdmin(ctx.member.role) ? { all: true } : { all: false, memberId: ctx.member.id }, ctx.now, { cursor });
  const names = await ownMachineNames(env.db, ctx.member.id, ctx.now, [...new Set(rows.map(row => row.machineId))]);
  const items = rows.map((row): UncapturedRootItem => ({
    machineId: row.machineId, machineName: names.get(row.machineId) ?? null, member: row.member, rootKey: row.rootKey, label: row.label,
    remote: row.remote, reason: isUncapturedReason(row.reason) ? row.reason : 'refused', misses: row.misses, held: isHeldState(row.held) ? row.held : 'held', firstSeenAt: row.firstSeenAt, lastSeenAt: row.lastSeenAt,
  }));
  return ok({ items, cursor: next } satisfies UncapturedAnswer);
}

/** What the connect takes: the project to join, or none for the one the remote names, or one created for it. */
export interface ConnectRequest {
  projectId?: string;
}

/**
 * Why a connect is refused, in `error`, with words in `reason`: the project that holds the repository's remote is
 * archived (409), another project holds its remote (409), or no project holds it and the machine's member may not
 * start one (400).
 */
export type ConnectRefusalCode = typeof connectRefusal.values[number];

/** A refused connect's answer. */
export interface ConnectRefusal {
  error: ConnectRefusalCode;
  reason: string;
}

const refuse = (status: 400 | 409, error: ConnectRefusalCode, reason: string): Response =>
  Response.json({ error, reason } satisfies ConnectRefusal, { status });

/** What the connect answers: the machine joins at a hook in the repository, within minutes. */
export interface ConnectAnswer {
  connected: true;
  machineId: string;
  rootKey: string;
  /** The project it will join; null where it joins what its remote names, or one created for it. */
  projectId: string | null;
}

export async function handleConnectUncaptured(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const machineId = ctx.params.machineId!;
  const rootKey = ctx.params.rootKey!;
  const row = await getUncaptured(env.db, machineId, rootKey);
  if (row === null || row.member.id !== ctx.member.id) return notFound();
  const body = ctx.request.headers.get('content-length') === '0' ? {} : await readJsonObject(ctx.request) ?? {};
  const projectId = body.projectId === undefined ? null : body.projectId;
  if (projectId !== null && typeof projectId !== 'string') return badRequest('projectId must be a project id');
  const holder = row.remote === null ? null : await remoteHolder(env.db, row.remote);
  // A remote an archived project holds joins that project or none: nothing is connected until an admin restores it.
  if (holder !== null && holder.archived) return refuse(409, 'archived', 'the project that holds this repository\'s remote is archived');
  if (projectId !== null) {
    const project = (await listVisibleProjects(env.db, ctx.member)).find((p) => p.projectId === projectId);
    if (project === undefined) return badRequest('projectId names no project that accepts capture');
    if (holder !== null && holder.projectId !== projectId) return refuse(409, 'remote_bound', 'this repository\'s remote already belongs to another project');
  } else if (holder === null && !(await mayCreateProjects(env.db, row.member.id))) {
    // The machine's own member creates the project when it joins; one who may not is answered here, not at the join.
    return refuse(400, 'auto_create_off', 'this server creates projects only on the dashboard: name the project to connect it to');
  }
  const written = await connectMachineRoot(env.db, machineId, rootKey, projectId ?? '', ctx.member.id, ctx.now);
  if (!written.applied && written.reason === 'conflict') return Response.json({ error: 'conflict', reason: 'the connections changed; retry the edit' }, { status: 409 });
  if (!written.applied) return written.reason === 'absent' ? notFound() : badRequest(written.detail ?? 'the connection could not be recorded');
  if (projectId !== null && holder === null && row.remote !== null && await recordProjectRemote(env.db, projectId, row.remote, ctx.now, row.member.id)) {
    connectAfterBinding(env, projectId, ctx.now);
  }
  // Connected: the machine joins at a hook in the repository, and "Needs you" has nothing more to ask.
  await commit(env.db, clearUncaptured(machineId, rootKey));
  await restoreMachineRoot(env.db, machineId, rootKey, ctx.member.id, ctx.now);
  emit({ kind: 'repository_connected', machineId, actor: ctx.member.id });
  return ok({ connected: true, machineId, rootKey, projectId } satisfies ConnectAnswer);
}

/** `POST /api/uncaptured/{machineId}/{rootKey}/dismiss`: optionally a folder on that machine never to ask about again. */
export interface DismissRequest {
  folder?: string;
}

/** What the dismissal answers: the repository is no longer listed, and the folder rule, when one was given, is saved. */
export interface DismissAnswer {
  dismissed: true;
  machineId: string;
  rootKey: string;
  folder: string | null;
}

const QUIET_FOLDERS = MACHINE_SETTING_SPECS['capture.quiet_roots'];

/**
 * Stop asking about a repository: it leaves "Needs you" and a later report of it is not listed. With `{ folder }`, the
 * machine also never asks about any repository under that folder; it stops reporting each at its next attempt there.
 * Only the member the machine belongs to may, as for connecting it. Nothing is captured or discarded.
 */
export async function handleDismissUncaptured(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const machineId = ctx.params.machineId!;
  const rootKey = ctx.params.rootKey!;
  const row = await getUncaptured(env.db, machineId, rootKey);
  if (row === null || row.member.id !== ctx.member.id) return notFound();
  const body = ctx.request.headers.get('content-length') === '0' ? {} : await readJsonObject(ctx.request) ?? {};
  const folder = body.folder === undefined ? null : body.folder;
  const example = `POST /api/uncaptured/${machineId}/${rootKey}/dismiss with {"folder":"~/scratch"}, or with {} to dismiss this repository alone`;
  if (folder !== null) {
    const refusal = typeof folder !== 'string' ? 'expected the folder as text'
      : folder.length > QUIET_FOLDERS.maxChars ? `expected at most ${QUIET_FOLDERS.maxChars} characters, got ${folder.length}` : captureFolderRefusal(folder);
    if (refusal !== null) return badRequest(`Nothing was dismissed: the folder was refused (${refusal}). Next call: ${example}.`);
  }
  const written = await dismissMachineRoot(env.db, { machineId, rootKey, label: row.label, folder: folder as string | null, actor: ctx.member.id, now: ctx.now });
  if (!written.applied) return dismissRefused(written, example);
  emit({ kind: 'repository_dismissed', machineId, actor: ctx.member.id });
  return ok({ dismissed: true, machineId, rootKey, folder: folder as string | null } satisfies DismissAnswer);
}

/**
 * `POST /api/uncaptured/{machineId}/{rootKey}/restore`: ask again about a dismissed repository, so its machine's next
 * report lists it. Only the member the machine belongs to may; another member's machine answers as an unknown one does.
 */
export async function handleRestoreUncaptured(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const machineId = ctx.params.machineId!;
  const rootKey = ctx.params.rootKey!;
  const written = await restoreMachineRoot(env.db, machineId, rootKey, ctx.member.id, ctx.now);
  if (written.applied) return ok({ restored: written.changed, machineId, rootKey });
  if (written.reason === 'absent') return notFound();
  const again = `Next call: repeat POST /api/uncaptured/${machineId}/${rootKey}/restore.`;
  return written.reason === 'conflict' ? Response.json({ error: 'conflict', reason: `This machine's settings changed while saving; nothing was restored. ${again}` }, { status: 409 })
    : badRequest(`Nothing was restored: ${written.detail ?? 'the setting could not be saved'}. ${again}`);
}

function dismissRefused(written: { reason: string; detail?: string }, example: string): Response {
  if (written.reason === 'absent') return notFound();
  if (written.reason === 'conflict') return Response.json({ error: 'conflict', reason: `This machine's settings changed while saving; nothing was dismissed. Next call: repeat ${example}.` }, { status: 409 });
  return badRequest(`Nothing was dismissed: ${written.detail ?? 'the setting could not be saved'}. Next call: ${example}.`);
}
