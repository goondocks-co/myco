/** Logins themselves: every one this server holds, without its value, and the writes that add one. */
import type { LoginKind } from '@goondocks/myco-shared/agents-list';
import type { RelationalStore } from '../../core/adapters.js';
import type { ListLogin } from '../../core/agents/list.js';
import { assertion, read, refusalCode, rows, write, type Bound } from '../index.js';
import { LOGIN_COLUMNS } from './lists.js';

export interface LoginRecord extends ListLogin { draftUntil: number | null; removedAt: number | null }
const every = read<[], LoginRecord>({ name: 'agents.logins', sql:
  `SELECT ${LOGIN_COLUMNS},l.draft_until AS draftUntil,l.removed_at AS removedAt FROM logins l LEFT JOIN deployment_secrets k ON k.name=l.sealed_name ORDER BY l.created_at,l.id` });
export const readLogins = (db: RelationalStore): Promise<readonly LoginRecord[]> => rows(db, every.bind());

const draft = write<[id: string, provider: string, kind: string, name: string, agent: string | null, sealed: string | null, endsAt: number | null, now: number, by: string, until: number]>({
  name: 'agents.draftLogin', sql: `INSERT INTO logins(id,provider,kind,name,agent,sealed_name,ends_at,created_at,created_by,draft_until) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)
    ON CONFLICT(id) DO UPDATE SET draft_until=CASE WHEN logins.draft_until IS NULL AND logins.removed_at IS NULL THEN NULL ELSE excluded.draft_until END,removed_at=NULL` });
export interface DraftLogin { id: string; provider: string; kind: LoginKind; name: string; agent: string | null; sealedName: string | null; endsAt: number | null }
/** A login no work can use until a list is saved with it, deleted at `until` otherwise. */
export const draftLogin = (login: DraftLogin, now: number, by: string, until: number): Bound =>
  draft.bind(login.id, login.provider, login.kind, login.name, login.agent, login.sealedName, login.endsAt, now, by, until);

const slotLogin = write<[id: string, provider: string, name: string, slot: string, now: number, by: string]>({ name: 'agents.slotLogin', sql:
  `INSERT INTO logins(id,provider,name,sealed_name,created_at,created_by) VALUES(?1,?2,?3,?4,?5,?6)
    ON CONFLICT(sealed_name) DO UPDATE SET removed_at=NULL,draft_until=NULL` });
/** The login a key kept for quick jobs, search or decisions is; what it is used for is not decided here. */
export const keepSlotLogin = (slot: string, provider: string, name: string, now: number, by: string): Bound => slotLogin.bind(`lg_${slot}`, provider, name, slot, now, by);
/** Agent work runs on the key, so only a save of the list changes it. */
export const KEY_ON_LIST = refusalCode('key_on_list');
const unlisted = assertion<[slot: string]>({ name: 'agents.keyUnlisted', refusal: KEY_ON_LIST,
  when: 'NOT EXISTS (SELECT 1 FROM logins l JOIN work_entries e ON e.login_id=l.id WHERE l.sealed_name=?1 AND e.removed_at IS NULL)' });
export const keyUnlisted = (slot: string): Bound => unlisted.bind(slot);
const slotGone = write<[slot: string]>({ name: 'agents.dropSlotLogin', sql: 'DELETE FROM logins WHERE sealed_name=?1' });
export const dropSlotLogin = (slot: string): Bound => slotGone.bind(slot);

const held = read<[ids: string], { id: string }>({ name: 'agents.goneSignIns', sql:
  `SELECT j.value AS id FROM json_each(?1) j WHERE NOT EXISTS (SELECT 1 FROM logins l WHERE l.id=j.value)` });
/** The sign-ins a runner still holds for logins this server no longer has. */
export const goneSignIns = async (db: RelationalStore, ids: readonly string[]): Promise<string[]> => ids.length === 0 ? [] : (await rows(db, held.bind(JSON.stringify(ids)))).map(row => row.id);
