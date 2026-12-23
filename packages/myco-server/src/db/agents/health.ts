/** What each login last showed: why it stands down and when one job may try it again, and what has been proven with it. */
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { RUNNER_KEY_RECHECK_MS } from '@goondocks/myco-shared/runner-fleet';
import type { LoginFailure } from '@goondocks/myco-shared/run-diagnostic';
import { CLAIM_SELECTION_REFUSED } from '../runs/claim-refusals.js';
import { assertion, write, type Bound } from '../index.js';
import { PROBING } from './lists.js';

/** One value of one login where its health is kept: `runner` is empty for a sealed value. */
export interface LoginVersion { login: string; runner: string; version: string; sealedName: string | null }

const CURRENT = (sealed: string, version: string) => `(${sealed} IS NULL OR EXISTS (SELECT 1 FROM deployment_secrets WHERE name=${sealed} AND iv=${version}))`;
const STANDING = `login_id=?2 AND runner_id=?3 AND version=?4`;

/** The login may be handed out: the machine's own, or one here that is neither removed nor past its draft time, on the value it was opened as. */
export const USABLE = (login: string, sealed: string, version: string, now: string) => `(${login} GLOB 'lg_own_*'
  OR EXISTS (SELECT 1 FROM logins u WHERE u.id=${login} AND u.removed_at IS NULL AND (u.draft_until IS NULL OR u.draft_until>${now}))) AND ${CURRENT(sealed, version)}`;
const usable = assertion<[login: string, sealed: string | null, version: string, now: number]>({ name: 'agents.loginUsable', refusal: CLAIM_SELECTION_REFUSED, when: USABLE('?1', '?2', '?3', '?4') });
/** Nothing, neither a job nor a test, takes a login that may no longer be handed out. */
export const loginUsable = ({ login, version, sealedName }: LoginVersion, now: number): Bound => usable.bind(login, sealedName, version, now);

const claimable = assertion<[revision: number, login: string, runner: string, version: string, now: number]>({
  name: 'agents.claimEntry', refusal: CLAIM_SELECTION_REFUSED, when: `COALESCE((SELECT revision FROM work_lists WHERE runner_id=''),0)=?1
    AND NOT EXISTS (SELECT 1 FROM login_health h WHERE h.${STANDING.replaceAll(' AND ', ' AND h.')} AND NOT (h.retry_at<=?5 AND NOT ${PROBING('?5')}))`,
});
/** A job is taken only while the list and the login are the ones it was judged by, and the login may take a job. */
export const admitClaimedEntry = (revision: number, taken: LoginVersion, now: number): Bound[] =>
  [loginUsable(taken, now), claimable.bind(revision, taken.login, taken.runner, taken.version, now)];

const probe = write<[holder: string, login: string, runner: string, version: string, now: number]>({
  name: 'agents.reserveRecheck', sql: `UPDATE login_health SET probe=?1,retry_at=?5+${RUNNER_KEY_RECHECK_MS} WHERE ${STANDING} AND failure IS NOT NULL` });
/** The run or test `holder` is the one recheck of a login that stands down; it changes nothing for one that does not. */
export const reserveRecheck = (holder: string, { login, runner, version }: LoginVersion, now: number): Bound => probe.bind(holder, login, runner, version, now);

/** True while the run or test `holder` ended at this instant, so a report that lost its place writes nothing. */
const ENDED = (holder: string, at: string) => `(EXISTS (SELECT 1 FROM agent_runs WHERE dispatched_by=${holder} AND status<>'${runStatus.key.running}' AND completed_at=${at})
  OR EXISTS (SELECT 1 FROM agent_tests WHERE id=${holder} AND finished_at=${at}))`;

const fail = write<[holder: string, login: string, runner: string, version: string, sealed: string | null, failure: string, now: number, retryAt: number]>({
  name: 'agents.standDown', sql: `INSERT INTO login_health(login_id,runner_id,version,failure,since,failed_at,retry_at)
    SELECT ?2,?3,?4,?6,?7,?7,?8 WHERE ${CURRENT('?5', '?4')} AND ${ENDED('?1', '?7')}
    ON CONFLICT(login_id,runner_id) DO UPDATE SET since=CASE WHEN login_health.version=excluded.version AND login_health.failure IS NOT NULL THEN login_health.since ELSE excluded.since END,
      version=excluded.version,failure=excluded.failure,failed_at=excluded.failed_at,retry_at=excluded.retry_at,probe=CASE WHEN login_health.probe=?1 THEN NULL ELSE login_health.probe END` });
/** The furthest away a reported reset is believed. */
const MAX_RESET_MS = 32 * 86_400_000;
/** The login failed: it stands down until it is fixed, its limit resets, or one hourly recheck passes. */
export function standDown(holder: string, { login, runner, version, sealedName }: LoginVersion, failure: LoginFailure, now: number, resetsAt?: number): Bound {
  const reset = failure === 'usage_limit' && resetsAt !== undefined && resetsAt > now && resetsAt <= now + MAX_RESET_MS ? resetsAt : now + RUNNER_KEY_RECHECK_MS;
  return fail.bind(holder, login, runner, version, sealedName, failure, now, reset);
}

/** When the run or test `holder` was taken. */
const BEGAN = (holder: string) => `COALESCE((SELECT started_at FROM agent_runs WHERE dispatched_by=${holder}),(SELECT claimed_at FROM agent_tests WHERE id=${holder}))`;
const recover = write<[holder: string, login: string, runner: string, version: string, at: number]>({
  name: 'agents.recover', sql: `DELETE FROM login_health WHERE ${STANDING} AND ${ENDED('?1', '?5')} AND failed_at<${BEGAN('?1')}` });
/** The login works again: any run or test taken after it last failed shows it. One taken before says nothing about it now. */
export const recoverLogin = (holder: string, { login, runner, version }: LoginVersion, now: number): Bound => recover.bind(holder, login, runner, version, now);

const reported = write<[runner: string, agents: string]>({ name: 'agents.reportedSignOut', sql:
  `UPDATE login_health SET retry_at=0 WHERE runner_id=?1 AND failure='signed_out' AND retry_at>0
    AND login_id IN (SELECT 'lg_own_'||value FROM json_each(?2))` });
/** Agents a runner itself reports signed out: its next report that one is signed in may take a job at once. */
export const reportedSignOuts = (runnerId: string, agents: readonly string[]): Bound => reported.bind(runnerId, JSON.stringify(agents));

export interface Proven { runner: string; login: string; agent: string; model: string; effort: string | null; version: string; agentVersion: string | null; worked: boolean }
const proof = write<[holder: string, now: number, runner: string, login: string, agent: string, model: string, effort: string, version: string, agentVersion: string, worked: number]>({
  name: 'agents.prove', sql: `INSERT INTO entry_proofs(runner_id,login_id,agent,model,effort,version,agent_version,worked,at)
    SELECT ?3,?4,?5,?6,?7,?8,?9,?10,?2 WHERE ${ENDED('?1', '?2')}
    ON CONFLICT(runner_id,login_id,agent,model,effort) DO UPDATE SET version=excluded.version,agent_version=excluded.agent_version,worked=excluded.worked,at=excluded.at` });
/** What a finished run or test showed of a login with one model and effort on its runner. */
export const prove = (holder: string, proven: Proven, now: number): Bound => proof.bind(holder, now, proven.runner, proven.login, proven.agent,
  proven.model, proven.effort ?? '', proven.version, proven.agentVersion ?? '', Number(proven.worked));
