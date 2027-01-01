/** Changes to the list of who does Myco's work: the whole list at once, its logins with it, and what is swept once undo has passed. */
import { DRAFT_LOGIN_MS } from '@goondocks/myco-shared/agents-list';
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import type { TierChoices } from '../../core/agents/list.js';
import type { RelationalStore } from '../../core/adapters.js';
import { assertion, commit, read, refusalCode, rows, write, type Bound } from '../index.js';

/** The list, an entry or a login changed since the writer read it. */
export const AGENTS_LIST_CONFLICT = refusalCode('agents_list_conflict');
/** How long a removed entry and its login can be brought back. */
export const UNDO_MS = DRAFT_LOGIN_MS;

/** An entry names the login. */
const LIVE_LOGIN = (id: string) => `EXISTS (SELECT 1 FROM work_entries e WHERE e.login_id=${id} AND e.removed_at IS NULL)`;
/** Something holds the login now: an entry, a test in time, or a job still running, whose text its value masks. */
const IN_USE = (id: string, now: string) => `(${LIVE_LOGIN(id)}
  OR EXISTS (SELECT 1 FROM agent_tests t INDEXED BY idx_agent_tests_open WHERE t.state IN ('waiting','running') AND t.login_id=${id} AND t.ends_at>${now})
  OR EXISTS (SELECT 1 FROM agent_runs r INDEXED BY idx_agent_runs_claimable WHERE r.status='${runStatus.key.running}' AND r.login_id=${id}))`;

const unchanged = assertion<[revision: number, logins: string]>({ name: 'agents.listUnchanged', refusal: AGENTS_LIST_CONFLICT,
  when: `COALESCE((SELECT revision FROM work_lists WHERE runner_id=''),0)=?1 AND NOT EXISTS (SELECT 1 FROM json_each(?2) j WHERE NOT EXISTS (
    SELECT 1 FROM logins l WHERE l.id=json_extract(j.value,'$.id') AND (SELECT k.iv FROM deployment_secrets k WHERE k.name=l.sealed_name) IS json_extract(j.value,'$.value')))` });
const bump = write<[chosen: number, now: number, by: string]>({ name: 'agents.bumpRevision', sql:
  `INSERT INTO work_lists(runner_id,revision,chosen,changed_at,changed_by) VALUES('',1,?1,?2,?3)
    ON CONFLICT(runner_id) DO UPDATE SET revision=revision+1,chosen=MAX(chosen,excluded.chosen),changed_at=excluded.changed_at,changed_by=excluded.changed_by` });
/** Any change of an entry or a login moves the one revision, so work judged by what stood before is not taken. */
export const bumpRevision = (chosen: boolean, now: number, by: string): Bound => bump.bind(Number(chosen), now, by);

const ownList = write<[runner: string, now: number, by: string]>({ name: 'agents.keepOwnList', sql:
  `INSERT INTO work_lists(runner_id,revision,chosen,changed_at,changed_by) VALUES(?1,1,1,?2,?3)
    ON CONFLICT(runner_id) DO UPDATE SET changed_at=excluded.changed_at,changed_by=excluded.changed_by` });
const followServer = write<[runner: string]>({ name: 'agents.dropOwnList', sql: "DELETE FROM work_lists WHERE runner_id=?1 AND runner_id<>''" });
const storeEntries = write<[runner: string, entries: string]>({ name: 'agents.storeEntries', sql:
  `INSERT INTO work_entries(id,runner_id,position,agent,login_id,models,efforts)
    SELECT json_extract(value,'$.id'),?1,key,json_extract(value,'$.agent'),json_extract(value,'$.login'),json_extract(value,'$.models'),json_extract(value,'$.efforts') FROM json_each(?2) WHERE 1
    ON CONFLICT(id) DO UPDATE SET position=excluded.position,login_id=excluded.login_id,models=excluded.models,efforts=excluded.efforts,removed_at=NULL` });
const removeOthers = write<[runner: string, kept: string, now: number]>({ name: 'agents.removeEntries', sql:
  'UPDATE work_entries SET removed_at=?3 WHERE runner_id=?1 AND removed_at IS NULL AND id NOT IN (SELECT value FROM json_each(?2))' });
const storeModels = write<[entries: string]>({ name: 'agents.storeModels', sql:
  `INSERT INTO agent_models(agent,models,efforts) SELECT json_extract(value,'$.agent'),json_extract(value,'$.models'),json_extract(value,'$.efforts') FROM json_each(?1) WHERE 1
    ON CONFLICT(agent) DO UPDATE SET models=excluded.models,efforts=excluded.efforts` });
const machineLogins = write<[logins: string, now: number, by: string]>({ name: 'agents.storeMachineLogins', sql:
  `INSERT INTO logins(id,provider,kind,name,agent,created_at,created_by)
    SELECT json_extract(value,'$.id'),json_extract(value,'$.provider'),'machine-sign-in',json_extract(value,'$.name'),json_extract(value,'$.agent'),?2,?3 FROM json_each(?1) WHERE 1 ON CONFLICT(id) DO NOTHING` });
const keepUsed = write<[]>({ name: 'agents.keepUsedLogins', sql:
  `UPDATE logins SET draft_until=NULL,removed_at=NULL WHERE (draft_until IS NOT NULL OR removed_at IS NOT NULL) AND ${LIVE_LOGIN('logins.id')}` });
const removeUnused = write<[now: number, candidates: string]>({ name: 'agents.removeUnusedLogins', sql:
  `UPDATE logins SET removed_at=?1 WHERE removed_at IS NULL AND id IN (SELECT value FROM json_each(?2)) AND NOT ${LIVE_LOGIN('logins.id')}` });

export interface StoredEntry { id: string; agent: string; login: string; models: TierChoices; efforts: TierChoices }
export interface ListSave {
  revision: number; now: number; by: string;
  /** The runner whose own list this is; empty for the server's. */
  runner: string;
  /** Null gives the runner the server's list again. */
  entries: readonly StoredEntry[] | null;
  /** The entries whose models were named, so an entry added later for the same agent starts from them. */
  models: readonly StoredEntry[];
  machineLogins: readonly { id: string; provider: string; name: string; agent: string }[];
  /** Every stored login the entries name, each on the sealed value it was judged with; null for a sign-in or a missing value. */
  required: readonly { id: string; value: string | null }[];
  /** Logins that go when this save leaves nothing using them. */
  leaving: readonly string[];
}
/** The whole list as one write, refused where anything it was made from has changed. */
export async function saveList(db: RelationalStore, save: ListSave): Promise<void> {
  const { runner, entries, now, by } = save;
  await commit(db,
    unchanged.bind(save.revision, JSON.stringify(save.required)),
    bumpRevision(runner === '', now, by),
    ...(runner === '' ? [] : [entries === null ? followServer.bind(runner) : ownList.bind(runner, now, by)]),
    machineLogins.bind(JSON.stringify(save.machineLogins), now, by),
    storeEntries.bind(runner, JSON.stringify(entries ?? [])),
    removeOthers.bind(runner, JSON.stringify((entries ?? []).map(entry => entry.id)), now),
    storeModels.bind(JSON.stringify(save.models)),
    keepUsed.bind(),
    removeUnused.bind(now, JSON.stringify(save.leaving)));
}

export interface EntryRecord { id: string; runnerId: string; agent: string; loginId: string; models: string; efforts: string; removedAt: number | null }
const entries = read<[since: number], EntryRecord>({ name: 'agents.entriesToSave', sql:
  `SELECT id,runner_id AS runnerId,agent,login_id AS loginId,models,efforts,removed_at AS removedAt FROM work_entries WHERE removed_at IS NULL OR removed_at>?1 ORDER BY runner_id,position` });
/** Every entry, with those an undo can still bring back. */
export const entriesToSave = (db: RelationalStore, now: number): Promise<readonly EntryRecord[]> => rows(db, entries.bind(now - UNDO_MS));

const GONE = `(removed_at<=?1 OR draft_until<=?2) AND NOT ${IN_USE('logins.id', '?2')}`;
const keepInUse = write<[slots: string]>({ name: 'agents.keepLoginsInUse', sql:
  'UPDATE logins SET removed_at=NULL,draft_until=NULL WHERE (removed_at IS NOT NULL OR draft_until IS NOT NULL) AND sealed_name IN (SELECT value FROM json_each(?1))' });
const goneSecrets = write<[cut: number, now: number]>({ name: 'agents.sweepSecrets', sql: `DELETE FROM deployment_secrets WHERE name IN (SELECT sealed_name FROM logins WHERE sealed_name IS NOT NULL AND ${GONE})` });
const goneLogins = write<[cut: number, now: number], { id: string }>({ name: 'agents.sweepLogins', sql: `DELETE FROM logins WHERE ${GONE} RETURNING id` });
const goneEntries = write<[cut: number]>({ name: 'agents.sweepEntries', sql: `DELETE FROM work_entries WHERE removed_at<=?1 OR (runner_id<>'' AND NOT EXISTS (SELECT 1 FROM runners r WHERE r.id=runner_id AND r.state<>'removed'))` });
const goneLists = write<[]>({ name: 'agents.sweepLists', sql: `DELETE FROM work_lists WHERE runner_id<>'' AND NOT EXISTS (SELECT 1 FROM runners r WHERE r.id=runner_id AND r.state<>'removed')` });
const HERE = `(EXISTS (SELECT 1 FROM logins l WHERE l.id=login_id) OR ${LIVE_LOGIN('login_id')} OR login_id GLOB 'lg_own_*') AND (runner_id='' OR EXISTS (SELECT 1 FROM runners r WHERE r.id=runner_id AND r.state<>'removed'))`;
const goneHealth = write<[]>({ name: 'agents.sweepHealth', sql: `DELETE FROM login_health WHERE NOT (${HERE})` });
const goneProofs = write<[]>({ name: 'agents.sweepProofs', sql: `DELETE FROM entry_proofs WHERE NOT (${HERE})` });
/**
 * Deletes drafts nobody saved, entries and logins removed longer ago than an undo reaches, and what was known of them.
 * `inUse` names the stored keys other work uses now: a login on one of them stays, whatever list it left.
 */
export const sweepList = (now: number, inUse: readonly string[]): Bound[] => [keepInUse.bind(JSON.stringify(inUse)), goneSecrets.bind(now - UNDO_MS, now), goneLogins.bind(now - UNDO_MS, now), goneEntries.bind(now - UNDO_MS), goneLists.bind(), goneHealth.bind(), goneProofs.bind()];
