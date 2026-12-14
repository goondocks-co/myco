import { runStatus } from '@goondocks/myco-shared/vocabulary';
import type { RelationalStore } from '../../core/adapters.js';
import { CONTACT_THROTTLE_MS } from '../../constants.js';
import { commit, first, read, readSet, write, type Bound } from '../index.js';

const lastContact = read<[], { at: number | null }>({ name: 'runners.lastContact', sql:
  'SELECT MAX(last_seen_at) AS at FROM runner_contacts' });
/** The latest instant any worker reported in, or null when none ever has. */
export const lastContactAt = async (db: RelationalStore): Promise<number | null> => (await first(db, lastContact.bind()))?.at ?? null;

const recentCapabilitiesRead = read<[since: number], { capabilities: string | null }>({ name: 'runners.recentCapabilities', sql:
  `SELECT w.capabilities FROM runner_contacts w JOIN runners r ON r.id = w.runner_id WHERE w.last_seen_at >= ?1 AND r.state = 'enabled'` });
export const recentCapabilityRows = async (db: RelationalStore, since: number) => (await readSet(db, recentCapabilitiesRead.bind(since)))[0];

export interface RecentRunnerReport {
  runner_id: string;
  machine_id: string | null;
  offers: string | null;
  capabilities: string | null;
  updated_at: number;
  credential_choices: string;
  availability: string | null;
  readiness_reason: string | null;
  observed_at: number | null;
  last_result: string | null;
}

const recentRunners = read<[since: number, now: number], RecentRunnerReport>({ name: 'runners.recentRunnerReports', sql:
  `SELECT w.runner_id, w.machine_id, w.offers, w.capabilities, w.updated_at, r.credential_choices,
      o.availability, o.reason AS readiness_reason, o.observed_at, u.last_result
    FROM runner_contacts w INDEXED BY idx_runner_contacts_seen
    JOIN runners r ON r.id = w.runner_id
    LEFT JOIN runner_observations o ON o.runner_id = r.id
    LEFT JOIN runner_update_reports u ON u.runner_id = r.id
    WHERE w.last_seen_at >= ?1 AND r.state = 'enabled' AND EXISTS (
      SELECT 1 FROM runner_credentials c WHERE c.runner_id = r.id AND c.epoch = r.credential_epoch
        AND c.revoked_at IS NULL AND c.expires_at > ?2)` });
/** Workers heard from at or after the given instant that may still claim, in one snapshot. */
export const recentReportRows = (db: RelationalStore, since: number, now: number) => readSet(db, recentRunners.bind(since, now));

const upsertObservation = write<[runner: string, arch: string | null, state: string, reason: string, now: number]>({ name: 'runners.observation', sql:
  `INSERT INTO runner_observations(runner_id,arch,availability,reason,observed_at) VALUES (?1,?2,?3,?4,?5)
    ON CONFLICT(runner_id) DO UPDATE SET arch = COALESCE(excluded.arch, runner_observations.arch),
      availability = excluded.availability, reason = excluded.reason, observed_at = excluded.observed_at
    WHERE excluded.observed_at >= runner_observations.observed_at AND (runner_observations.availability <> excluded.availability OR runner_observations.reason <> excluded.reason
      OR runner_observations.arch IS NOT COALESCE(excluded.arch, runner_observations.arch)
      OR runner_observations.observed_at <= excluded.observed_at - ${CONTACT_THROTTLE_MS})` });
export const runnerObservationWrite = (runnerId: string, observation: { arch: string | null; state: string; reason: string }, now: number): Bound =>
  upsertObservation.bind(runnerId, observation.arch, observation.state, observation.reason, now);

const clearRunnerContact = write<[runner: string]>({ name: 'runners.clearContact', sql: 'DELETE FROM runner_contacts WHERE runner_id = ?1' });
const clearRunnerObservation = write<[runner: string]>({ name: 'runners.clearObservation', sql: 'DELETE FROM runner_observations WHERE runner_id = ?1' });
/** A replacement must report its own contact and readiness before it is considered connected. */
export const runnerContactInvalidations = (runnerId: string): readonly Bound[] => [clearRunnerContact.bind(runnerId), clearRunnerObservation.bind(runnerId)];

const pruneRunners = write<[cutoff: number, now: number, batch: number], { runner_id: string }>({ name: 'runners.pruneRunnerContacts', sql:
  `DELETE FROM runner_contacts WHERE runner_id IN (
    SELECT runner_id FROM runner_contacts WHERE last_seen_at < ?1
      AND runner_id NOT IN (SELECT leased_runner_id FROM agent_runs INDEXED BY idx_agent_runs_runner_lease WHERE leased_runner_id IS NOT NULL AND status = '${runStatus.key.running}' AND lease_expires_at > ?2)
    ORDER BY last_seen_at LIMIT ?3) RETURNING runner_id` });

/** Forget expired runner contacts that hold no live lease. */
export async function retireWorkerContacts(db: RelationalStore, now: number, olderThanMs: number, batch: number): Promise<number> {
  const [runners] = await commit(db, pruneRunners.bind(now - olderThanMs, now, batch));
  return runners.results.length;
}
