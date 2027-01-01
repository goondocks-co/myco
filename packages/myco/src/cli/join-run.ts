/** What every step of a join pass asks the Deployment for, and how it is answered. */
import { UNCAPTURED_STATE_PATH } from '@goondocks/myco-shared/member-protocol';
import type { AutoJoinState } from '../member/auto-join.js';
import { seedMachineSettings } from '../member/machine-settings.js';
import { readDeploymentMembership, type DeploymentMembership } from '../member/registry.js';
import type { ServerHold } from '../member/server-hold.js';
import { projectHoldingRemote, type HeldProject } from './deployment-projects.js';
import { openDeploymentRequests, ROUTE_MISSING, type DeploymentOutcome } from './deployment-reader.js';
import type { MemberCliDeps } from './member.js';

/** How long one request of a join waits for the Deployment. */
export const REQUEST_TIMEOUT_MS = 30_000;
/** Why nothing is decided of a repository until the Deployment says which folders this machine captures. */
export const FOLDERS_UNREAD = 'this machine’s capture folders have not been read';

/** What one repository's attempt came to. */
export type AutoJoinResult =
  | { root: string; result: 'joined'; projectId: string; moved: number; imported: number; toolsPending?: true }
  | { root: string; result: 'connected' | 'connected-elsewhere'; toolsPending?: true }
  | { root: string; result: 'delivered'; projectId: string; moved: number }
  | { root: string; result: 'silent' | 'busy' | 'left' | 'binding-unavailable' }
  | { root: string; result: AutoJoinState['outcome']; reason?: string; hold?: ServerHold };

/** What an attempt runs with: `importNow` brings the past sessions in the attempt (by hand); the helper queues them. */
export type AttemptRun = MemberCliDeps & { mycoHome: string; now: () => number; importNow: boolean; idle?: true; refreshed?: Set<string>;
  /** The Project holding each remote, asked for once in a pass. */
  holders?: Map<string, DeploymentOutcome<HeldProject | null>> };

/** Requests to the Deployment as `membership`'s member alone: refused once someone else has signed in since it was read. */
export async function openJoinRequests({ serverUrl, memberId }: Pick<DeploymentMembership, 'serverUrl' | 'memberId'>, run: AttemptRun): ReturnType<typeof openDeploymentRequests> {
  const opened = await openDeploymentRequests('registry', { ...run, requestTimeoutMs: REQUEST_TIMEOUT_MS, member: { memberId } }, serverUrl);
  return !opened.ok && readDeploymentMembership(serverUrl, run.mycoHome)?.memberId !== memberId
    ? { ok: false, error: { code: 'deferred', message: 'another member has signed in on this machine' } } : opened;
}

/** One repository's part of a pass: what fails there is told, and every other goes on. */
export async function isolateRepository<T>(root: string, err: (line: string) => void, work: () => Promise<T>): Promise<T | undefined> {
  try { return await work(); }
  catch (error) { err(`auto-join ${root}: ${error instanceof Error ? error.message : String(error)}; work retained`); }
}

/** A helper pass reads one settings snapshot per Deployment, including connections made during backoff. */
export async function refreshJoinSettings(membership: DeploymentMembership, run: AttemptRun): Promise<void> {
  if (run.refreshed?.has(membership.serverUrl)) return;
  if (await seedMachineSettings(membership, { mycoHome: run.mycoHome, fetch: run.fetch })) run.refreshed?.add(membership.serverUrl);
}

/** The Project holding `remote` that this person is in, asked for once in a pass; none on a Deployment that cannot say. */
export async function projectOf(remote: string, membership: DeploymentMembership, run: AttemptRun): Promise<DeploymentOutcome<HeldProject | null>> {
  const asked = JSON.stringify([membership.serverUrl, membership.memberId, membership.tokenId, remote]);
  const known = run.holders?.get(asked);
  if (known !== undefined) return known;
  const opened = await openJoinRequests(membership, run);
  const answer = opened.ok ? await projectHoldingRemote(opened.value, remote) : opened;
  const holder = !answer.ok && answer.error.code === ROUTE_MISSING ? { ok: true as const, value: null } : answer;
  run.holders?.set(asked, holder);
  return holder;
}

/** Tell the Deployment to forget the report. A refusal leaves the report eligible for retry. */
export async function withdrawReport(client: { post: (path: string, body: Record<string, unknown>) => Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; error: { message: string; hold?: ServerHold } }> }, rootKey: string, state: 'quiet' | 'withdrawn'): Promise<{ message: string; hold?: ServerHold } | null> {
  const told = await client.post(UNCAPTURED_STATE_PATH, { rootKey, state });
  if (!told.ok) return { message: `the Deployment did not forget its report: ${told.error.message}`, hold: told.error.hold };
  return told.value.persisted === true ? null : { message: `the Deployment did not forget its report: ${String(told.value.reason ?? told.value.code ?? 'acknowledgment missing')}` };
}
