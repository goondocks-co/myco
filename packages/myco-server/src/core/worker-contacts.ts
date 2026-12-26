import { runStatus, contactOutcome } from '@goondocks/myco-shared/vocabulary';
import { contactAuthorityIndex, runnerContactUpsert } from '../db/runs/contact-writes.js';
import type { Bound } from '../db/index.js';
import { isOfferUnavailableReason, offersAgentInstalled, parseHarnessSignInFailure, harnessSignInFailureWords, runnerOwnSignInReady, type HarnessSignInFailure, type OfferUnavailableReason } from '@goondocks/myco-shared/runner-fleet';
import type { RelationalStore } from './adapters.js';
import { CONTACT_THROTTLE_MS, WORKER_LEASE_MS } from '../constants.js';
import { renewingLeaseAuthority } from '../db/runners/lease-authority.js';
import type { LeaseHolder } from './worker-lease.js';
import { lastContactAt, recentCapabilityRows, recentReportRows, retireWorkerContacts, runnerObservationWrite } from '../db/runners/contacts.js';
import { fleetRows, removedRunnerRows, type RunnerFleetRow } from '../db/runners/fleet-rows.js';
import type { AdmittedProjects } from '../read/scope.js';
import { heldRun, runnerDisplay, type RunnerFleetRecord, type FleetRun, type RunnerAvailability } from '@goondocks/myco-shared/runner-fleet';
import { MODEL_CATALOG_FRESH_MS, parseModelCatalog } from '@goondocks/myco-shared/execution-profile';
import { retiredRunnerHarness, retiredRunnerHarnessNotices } from '@goondocks/myco-shared/runner-fleet';
import type { JudgedWork } from './agent-standing.js';
import { runnerList, type AgentLists } from './agent-list.js';
import { reportedVersion, type PreviewReport } from './worker-selection.js';
import { isRunnerUpdateText, RUNNER_UPDATE_RESULTS } from '@goondocks/myco-shared/runner-update';
import semver from 'semver';
import type { ProfileCapability } from '@goondocks/myco-shared/execution-profile';

/** A harness a worker reports, as it reports it. `authenticated` is the worker's own probe, not a provider check. */
export interface ReportedHarness {
  id: string;
  installed?: boolean;
  authenticated: boolean;
  unavailableReason?: OfferUnavailableReason;
  signInFailure?: HarnessSignInFailure;
  profile?: ProfileCapability;
  /** The coding agent's own version, as the worker read it; absent where it reported none. */
  version?: string;
}

/** Why the worker's last claim took no run, in the claim's own vocabulary; null when it took one. */
export type ContactOutcome = typeof contactOutcome.values[number];

/** Whether a stored value belongs to the contact outcome vocabulary. */
export const isContactOutcome = (value: string): value is ContactOutcome => contactOutcome.has(value);

/** How much of a worker's report is kept, so one poll can never grow the row without bound. */
const MAX_OFFERS = 16;
const MAX_CAPABILITIES = 16;
const MAX_ID = 64;
const MAX_METADATA = 128;

/**
 * How recently a worker must have been heard from to count as attached. The
 * lease is the Deployment's own statement of how long a worker may go quiet
 * while still holding work, so it is the same bound here; nothing guesses at a
 * second, longer threshold for a worker that has stopped.
 */
export const CONTACT_RECENT_MS = WORKER_LEASE_MS;

/**
 * How long a worker's last observation is kept once nothing is heard from it.
 * A fixed horizon, not a setting: this is a diagnostic trace, and an owner who
 * wants a worker gone stops running it.
 */
export const WORKER_CONTACT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** A worker's stored observation, as read back. */
interface WorkerContact {
  credentialId: string;
  machineId: string | null;
  /** Null when the stored report cannot be read; an empty list is a worker reporting none. */
  offers: ReportedHarness[] | null;
  capabilities: string[] | null;
  lastReason: ContactOutcome | null;
  lastSeenAt: number;
}

/** One runner as the status surface reports it. `credentialId` is its stable runner id. */
export interface WorkerFleetRow extends WorkerContact {
  runnerDetails?: RunnerFleetRecord;
  runner: { id: string; name: string; state: 'enabled' | 'paused' | 'removed' } | null;
  /** Held from a live lease, which decides busy; a stored claim reason never does. True where the reader may not see the run it holds. */
  busy: { runId: string; projectId: string; task: string | null; leaseExpiresAt: number } | true | null;
  /** Whether a claim from this credential would be admitted now: the worker route's own rule, credential and role together. */
  eligible: boolean;
  /** Whether the last contact is inside `CONTACT_RECENT_MS`. */
  recent: boolean;
  /** The agent the run it holds was claimed for; null where it holds none. */
  busyAgent?: string | null;
  /** Each kind of agent work here, judged by the runner's list, where a reader asked for it. */
  work?: JudgedWork[];
}

function boundedOffers(offers: readonly ReportedHarness[]): ReportedHarness[] {
  return offers.slice(0, MAX_OFFERS).map((offer) => ({
    id: offer.id.slice(0, MAX_ID), ...(offer.installed === undefined ? {} : { installed: offer.installed === true }), authenticated: offer.authenticated === true,
    ...(isOfferUnavailableReason(offer.unavailableReason) ? { unavailableReason: offer.unavailableReason, signInFailure: parseHarnessSignInFailure(offer.signInFailure) } : {}),
    ...(offer.profile === undefined ? {} : { profile: offer.profile }),
    ...(reportedVersion(offer.version) === undefined ? {} : { version: offer.version }),
  }));
}

function boundedCapabilities(capabilities: readonly string[]): string[] {
  return capabilities.slice(0, MAX_CAPABILITIES).map((capability) => capability.slice(0, MAX_ID));
}

/** Stored evidence that cannot be read answers null: a reader states that it does not know, and never an empty report. */
export function parseOffers(raw: unknown): ReportedHarness[] | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const offers: ReportedHarness[] = [];
    for (const entry of parsed) {
      if (entry === null || typeof entry !== 'object' || typeof (entry as ReportedHarness).id !== 'string') return null;
      const offer = entry as ReportedHarness;
      const profile = offer.profile;
      const validProfile = profile !== null && typeof profile === 'object'
        && (profile.model === 'flag' || profile.model === 'config' || profile.model === 'none')
        && Array.isArray(profile.efforts) && profile.efforts.every((effort) => typeof effort === 'string');
      offers.push({ id: offer.id, ...(offer.installed === undefined ? {} : { installed: offer.installed === true }), authenticated: offer.authenticated === true,
        ...(isOfferUnavailableReason(offer.unavailableReason) ? { unavailableReason: offer.unavailableReason, signInFailure: parseHarnessSignInFailure(offer.signInFailure) } : {}), ...(validProfile ? { profile } : {}),
        ...(reportedVersion(offer.version) === undefined ? {} : { version: offer.version }) });
    }
    return offers;
  } catch {
    return null;
  }
}

const currentOffers = (report: ReportedHarness[] | null): ReportedHarness[] | null =>
  report?.filter(({ id }) => !retiredRunnerHarness(id)) ?? null;

function parseCapabilities(raw: unknown): string[] | null {
  if (typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    return parsed.every((entry) => typeof entry === 'string') ? parsed as string[] : null;
  } catch {
    return null;
  }
}

/**
 * Record a runner's contact under its stable id, with whatever it reports: machine, system and version metadata, its
 * offers and capabilities on a claim, and the claim's outcome. Unsupplied fields keep what is held. An unchanged
 * observation inside `CONTACT_THROTTLE_MS` writes nothing. Given a lease, the write lands only while that runner
 * holds it.
 */
export function runnerContactWrite(
  db: RelationalStore,
  contact: { runnerId: string; machineId?: string | null; os?: string | null; version?: string | null; offers?: readonly ReportedHarness[]; capabilities?: readonly string[]; reason?: ContactOutcome; now: number },
  lease?: { projectId: string; runId: string; attemptId?: string },
  worker?: LeaseHolder,
): Bound {
  const offers = contact.offers === undefined ? null : JSON.stringify(boundedOffers(contact.offers));
  const capabilities = contact.capabilities === undefined ? null : JSON.stringify(boundedCapabilities(contact.capabilities));
  const explicitOffers = contact.offers === undefined ? 0 : 1;
  const explicitCapabilities = contact.capabilities === undefined ? 0 : 1;
  const authority = lease === undefined || worker === undefined ? null : renewingLeaseAuthority(worker, contact.now, lease.attemptId);
  const text = (value: string | null | undefined, bound: number): string | null => (value == null ? null : value.slice(0, bound));
  return runnerContactUpsert[authority === null ? 0 : contactAuthorityIndex(lease?.attemptId)]!.bind(contact.runnerId, text(contact.machineId, MAX_ID), text(contact.os, MAX_METADATA), text(contact.version, MAX_ID), offers, capabilities, contact.reason ?? null, contact.now, contact.now, ...(authority === null ? [] : [lease!.projectId, lease!.runId, ...authority.params]), explicitOffers, explicitCapabilities, explicitOffers, CONTACT_THROTTLE_MS, explicitOffers, explicitCapabilities);
}

/** The registered runners and the attempts they are driving, which are told for the admitted Projects alone. `lastRuns` is for a page that shows them: without it no row names a completed or failed run. */
export async function readWorkerFleet(db: RelationalStore, admitted: AdmittedProjects, now: number, lastRuns = false): Promise<WorkerFleetRow[]> {
  const [runners] = await fleetRows(db, admitted, now, lastRuns);
  const heardAt = (row: WorkerFleetRow): number => row.lastSeenAt || heldRun(row.busy)?.leaseExpiresAt || 0;
  return runners.map(row => runnerFleetRow(row, now)).sort((left, right) => heardAt(right) - heardAt(left));
}

type UpdateMetadata = Pick<RunnerFleetRecord, 'lastResult' | 'blockedVersion' | 'updateState'>;
const emptyUpdateMetadata = (): UpdateMetadata => ({ lastResult: null, blockedVersion: null, updateState: null });
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** One unreadable update report affects only its runner; all other fleet facts remain readable. */
function storedUpdateMetadata(raw: unknown): { metadata: UpdateMetadata; unavailable: boolean } {
  if (raw == null) return { metadata: emptyUpdateMetadata(), unavailable: false };
  let parsed: unknown;
  try { parsed = JSON.parse(String(raw)); } catch { return { metadata: emptyUpdateMetadata(), unavailable: true }; }
  if (!isRecord(parsed)) return { metadata: emptyUpdateMetadata(), unavailable: true };
  const wrapped = 'lastResult' in parsed || 'updateState' in parsed || 'blockedVersion' in parsed;
  const result = wrapped ? parsed.lastResult : parsed;
  const block = wrapped ? parsed.blockedVersion : null;
  const state = wrapped ? parsed.updateState : null;
  if ((result != null && (!isRecord(result) || !isRunnerUpdateText(result.fromVersion, 64) || !isRunnerUpdateText(result.toVersion, 64)
      || !RUNNER_UPDATE_RESULTS.includes(result.result as typeof RUNNER_UPDATE_RESULTS[number]) || !Number.isSafeInteger(result.at)
      || (result.requestId !== undefined && !isRunnerUpdateText(result.requestId, 64))
      || (result.attemptId !== undefined && !isRunnerUpdateText(result.attemptId, 64))
      || (result.reason !== undefined && typeof result.reason !== 'string')))
    || (block != null && (!isRecord(block) || !isRunnerUpdateText(block.version, 64) || !Number.isSafeInteger(block.until)
      || typeof block.reason !== 'string')) || (state != null && !isRecord(state))
    || (state != null && (state.phase !== 'updating' && state.phase !== 'probation' && state.phase !== 'cleanup_pending'))
    || (state != null && (typeof state.since !== 'number' || !Number.isSafeInteger(state.since)))) {
    return { metadata: emptyUpdateMetadata(), unavailable: true };
  }
  return { metadata: { lastResult: result as UpdateMetadata['lastResult'], blockedVersion: block as UpdateMetadata['blockedVersion'],
    updateState: state as UpdateMetadata['updateState'] }, unavailable: false };
}

/** What a runner's own report says of its readiness. Whether a listed login can run there is judged after, from the list. */
function runnerReadiness(row: { availability: string | null; readiness_reason: string | null; observed_at: number | null; updated_at: number | null }, offers: ReportedHarness[] | null, credentialed: boolean,
  updateState: UpdateMetadata['updateState'], now: number): RunnerFleetRecord['readiness'] {
  if (!credentialed) return { state: 'unknown', code: 'registration', reason: 'No current authority to take new work. Approve replacement registration on this machine.', observedAt: now };
  const explicit = row.availability as RunnerAvailability | null;
  if (explicit === 'incompatible') return { state: explicit, code: explicit, reason: String(row.readiness_reason), observedAt: row.observed_at };
  if (updateState?.phase === 'updating' || updateState?.phase === 'probation')
    return { state: 'unknown', code: 'updating', reason: 'An update is holding new work until machine health is confirmed.', observedAt: updateState.since };
  if (explicit !== null && explicit !== 'ready')
    return { state: explicit, code: explicit, reason: String(row.readiness_reason), observedAt: row.observed_at };
  if (offers === null) return { state: 'unknown', code: 'unknown', reason: 'Agent sign-in and execution profiles are unavailable.',
    observedAt: row.updated_at };
  const signInFailure = offers.map(harnessSignInFailureWords).filter(Boolean).join(' ');
  if (!offers.some(offer => offersAgentInstalled(offer, offer.id) && runnerOwnSignInReady(offer))) return { state: 'unknown', code: 'not_signed_in',
    reason: signInFailure || 'Reported no signed-in eligible agent.', observedAt: row.updated_at };
  return { state: 'ready', code: 'ready', reason: ['Reports a signed-in eligible agent; provider access is untested.', signInFailure].filter(Boolean).join(' '), observedAt: row.updated_at };
}

const fleetRun = (value: string | null): FleetRun | null => value === null ? null : JSON.parse(value) as FleetRun;

/**
 * One registered runner, keyed by its stable id: a rotation never makes a second row. A runner is eligible while it is
 * enabled and holds a credential of its current epoch. Its catalogs appear as metadata; bodies are read on their own.
 */
function runnerFleetRow(row: RunnerFleetRow, now: number): WorkerFleetRow {
  const lastSeenAt = row.last_seen_at ?? 0;
  const state = row.state as RunnerFleetRecord['state'];
  const report = parseOffers(row.offers);
  const offers = currentOffers(report);
  const retiredHarnessNotices = retiredRunnerHarnessNotices(report ?? []);
  const capabilities = parseCapabilities(row.capabilities);
  const busy = row.busy === 0 ? null : row.run_id === null ? true : { runId: row.run_id, projectId: String(row.project_id), projectName: row.project_name, task: row.task, at: Number(row.started_at), status: runStatus.key.running, leaseExpiresAt: Number(row.lease_expires_at) };
  const { metadata, unavailable: updateMetadataUnavailable } = storedUpdateMetadata(row.last_result);
  const readiness = runnerReadiness(row, offers, row.credentialed === 1, metadata.updateState, now);
  const lastAttempted = fleetRun(row.last_attempted);
  const displaySeenAt = Math.max(lastSeenAt, row.last_contact_at ?? 0, lastAttempted?.at ?? 0);
  const connected = state !== 'removed' && lastSeenAt > 0 && now - lastSeenAt <= CONTACT_RECENT_MS;
  const models = JSON.parse(row.models) as Array<{ harness: string; source: string | null; available: number; fetchedAt: number; receivedAt: number }>;
  const details: RunnerFleetRecord = {
    id: row.id, name: row.name, machineId: row.registered_machine_id, state, revision: row.revision, createdAt: row.created_at, createdBy: row.created_by_member, removedAt: row.removed_at,
    lastSeenAt: displaySeenAt || null, connected, busy, display: 'Never contacted',
    awaitingReplacement: row.replacement_pending === 1, updateMetadataUnavailable,
    lastAttempted, lastCompleted: fleetRun(row.last_completed), lastFailed: fleetRun(row.last_failed),
    ...(retiredHarnessNotices.length === 0 ? {} : { retiredHarnessNotices }),
    offers, offersObservedAt: offers === null ? null : row.updated_at,
    capabilities, labels: parseCapabilities(row.labels), preference: null, os: row.os, arch: row.arch, version: row.version, readiness, lastReason: row.last_reason,
    models: models.filter(({ harness }) => !retiredRunnerHarness(harness)).map(model => ({ harness: model.harness, source: model.source, fetchedAt: model.fetchedAt, receivedAt: model.receivedAt,
      fresh: model.receivedAt >= now - MODEL_CATALOG_FRESH_MS, available: model.available === 1 })),
    channel: row.channel as RunnerFleetRecord['channel'],
    latestVersion: row.latest_version,
    updateAvailable: row.version !== null && row.latest_version !== null && semver.valid(row.version) !== null && semver.valid(row.latest_version) !== null && semver.gt(row.latest_version, row.version),
    lastCheckAt: row.last_check_at, ...metadata,
    updateRequest: row.update_request_id === null ? null : { id: row.update_request_id, requestedAt: Number(row.requested_at), clearBlock: true },
  };
  details.display = runnerDisplay(details);
  return {
    credentialId: details.id, machineId: row.machine_id, offers, capabilities, lastReason: details.lastReason as ContactOutcome | null, lastSeenAt: displaySeenAt, busy,
    eligible: state === 'enabled' && row.credentialed === 1, recent: connected, runner: { id: details.id, name: details.name, state }, runnerDetails: details, busyAgent: row.busy_harness,
  };
}

const REMOVED_PAGE_MAX = 200;

/** Removed runners, newest removal first: the separate view the active fleet no longer carries. */
export async function readRemovedRunners(db: RelationalStore, admitted: AdmittedProjects, now: number, limit: number, after: { removedAt: number; id: string } | null): Promise<{ runners: RunnerFleetRecord[]; cursor: { removedAt: number; id: string } | null }> {
  const bounded = Math.min(Math.max(1, limit), REMOVED_PAGE_MAX);
  const rows = await removedRunnerRows(db, admitted, now, bounded + 1, after);
  const runners = rows.slice(0, bounded).map(row => runnerFleetRow(row, now).runnerDetails!);
  const last = runners.at(-1);
  return { runners, cursor: rows.length > bounded && last !== undefined ? { removedAt: last.removedAt!, id: last.id } : null };
}

/** Record bounded, non-secret machine readiness from the supervisor's own contact loop. */
export const runnerObservation = (runnerId: string, observation: { arch: string | null; state: RunnerAvailability; reason: string }, now: number): Bound =>
  runnerObservationWrite(runnerId, observation, now);

/** What every runner is judged by beside its own report: the lists, and each runner's fresh model lists. */
export interface Judged { lists: AgentLists; models: ReadonlyMap<string, Readonly<Record<string, readonly string[]>>>; now: number }
export type RunnerReport = PreviewReport & { machineId: string | null };

const reportOf = (runnerId: string, machineId: string | null, offers: ReportedHarness[], capabilities: string[], { lists, models, now }: Judged): RunnerReport =>
  ({ credentialId: runnerId, machineId, offers, capabilities, list: runnerList(lists, runnerId, offers, now), models: models.get(runnerId) ?? {} });

/** A runner's report as the evaluator reads it. */
export const rowReport = (row: WorkerFleetRow, judged: Judged): RunnerReport => reportOf(row.credentialId, row.machineId, row.offers ?? [], row.capabilities ?? [], judged);

/** Readiness that leaves the answer to the runner's list: its machine is ready, whatever its agents' sign-ins say. */
export const machineReady = (readiness: RunnerFleetRecord['readiness']): boolean =>
  readiness.state === 'ready' || readiness.code === 'not_signed_in' || readiness.code === 'agent_unavailable';

/** Runners that could take work now: heard from lately, admitted, their machine ready and, unless `includeBusy`, free. */
export const availableRunners = (fleet: readonly WorkerFleetRow[], includeBusy = false): WorkerFleetRow[] =>
  fleet.filter(row => row.recent && row.eligible && (includeBusy || row.busy === null) && (row.runnerDetails === undefined || machineReady(row.runnerDetails.readiness)));

/** The latest instant any worker reported in, or null when none ever has. */
export const lastWorkerContactAt = (db: RelationalStore): Promise<number | null> => lastContactAt(db);

/** The capabilities every worker heard from within `CONTACT_RECENT_MS` of `now` reported, one list per worker. */
export async function recentWorkerCapabilities(db: RelationalStore, now: number): Promise<string[][]> {
  return (await recentCapabilityRows(db, now - CONTACT_RECENT_MS)).map((row) => parseCapabilities(row.capabilities) ?? []);
}

/** Every runner heard from lately whose machine is ready, as the evaluator reads it. */
export async function recentWorkerReports(db: RelationalStore, judged: Judged): Promise<RunnerReport[]> {
  const { now } = judged;
  const [runners] = await recentReportRows(db, now - CONTACT_RECENT_MS, now);
  return runners.flatMap(row => {
    const offers = currentOffers(parseOffers(row.offers));
    const { metadata } = storedUpdateMetadata(row.last_result);
    if (!machineReady(runnerReadiness(row, offers, true, metadata.updateState, now))) return [];
    return [reportOf(row.runner_id, row.machine_id, offers ?? [], parseCapabilities(row.capabilities) ?? [], judged)];
  });
}

/**
 * Retire worker contacts not heard from for `olderThanMs`, keeping any that hold a live lease. Bounded to `batch` rows per
 * call, taken by the sweep that already ends a worker's lease; the lease and contact age decide retention.
 */
export const pruneWorkerContacts = (db: RelationalStore, now: number, olderThanMs: number, batch: number): Promise<number> => retireWorkerContacts(db, now, olderThanMs, batch);

