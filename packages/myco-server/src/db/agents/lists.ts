/** The lists of who does Myco's work, their logins without any value, and what each login last showed on each runner. */
import { runStatus } from '@goondocks/myco-shared/vocabulary';
import type { LoginKind } from '@goondocks/myco-shared/agents-list';
import type { LoginFailure } from '@goondocks/myco-shared/run-diagnostic';
import { machineLogin, type AgentLists, type EntryProof, type ListEntry, type ListLogin, type LoginHealth, type TierChoices } from '../../core/agents/list.js';
import type { RelationalStore } from '../../core/adapters.js';
import { read, readSet, type Bound } from '../index.js';

interface EntryRow { id: string; runnerId: string; agent: string; loginId: string; models: string; efforts: string }
type LoginRow = Omit<ListLogin, 'kind'> & { kind: LoginKind | null };

/** Every runner's rows, or the server's and one runner's: the same columns, each along its key. */
const scoped = <Row>(name: string, sql: (one: boolean) => string) => ({
  all: read<[], Row>({ name: `agents.${name}`, sql: sql(false) }),
  one: read<[runner: string], Row>({ name: `agents.${name}OfRunner`, sql: sql(true) }),
});
const ofRunner = (one: boolean, column = 'runner_id') => one ? ` AND ${column} IN ('',?1)` : '';

const listRows = scoped<{ runnerId: string; revision: number; chosen: number }>('lists', one =>
  `SELECT runner_id AS runnerId,revision,chosen FROM work_lists WHERE 1${ofRunner(one)}`);
const entryRows = scoped<EntryRow>('entries', one =>
  `SELECT id,runner_id AS runnerId,agent,login_id AS loginId,models,efforts FROM work_entries
    WHERE removed_at IS NULL${ofRunner(one)} ORDER BY runner_id,position`);
export const LOGIN_COLUMNS = `l.id,l.provider,l.kind,l.name,l.agent,l.sealed_name AS sealedName,CASE WHEN l.sealed_name IS NULL THEN '' ELSE k.iv END AS version,l.ends_at AS endsAt`;
const loginRows = scoped<LoginRow>('listedLogins', one =>
  `SELECT ${LOGIN_COLUMNS} FROM logins l LEFT JOIN deployment_secrets k ON k.name=l.sealed_name WHERE l.id IN (
    SELECT login_id FROM work_entries WHERE removed_at IS NULL${ofRunner(one)})`);

/** The one test or run that rechecks a login holds it until it ends or its lease passes. */
export const PROBING = (now: string) => `(EXISTS (SELECT 1 FROM agent_runs r WHERE r.dispatched_by=h.probe AND r.status='${runStatus.key.running}' AND r.lease_expires_at>${now})
  OR EXISTS (SELECT 1 FROM agent_tests t WHERE t.id=h.probe AND t.state IN ('waiting','running') AND t.ends_at>${now}))`;
const healthRows = (one: boolean) => `SELECT h.login_id AS loginId,h.runner_id AS runnerId,h.version,h.failure,h.since,h.retry_at AS retryAt,${PROBING('?1')} AS probing
  FROM login_health h WHERE h.failure IS NOT NULL${one ? " AND h.runner_id IN ('',?2)" : ''}`;
type HealthRow = Omit<LoginHealth, 'probing'> & { failure: LoginFailure; probing: number };
const health = {
  all: read<[now: number], HealthRow>({ name: 'agents.health', sql: healthRows(false) }),
  one: read<[now: number, runner: string], HealthRow>({ name: 'agents.healthOfRunner', sql: healthRows(true) }),
};
const PROOF_COLUMNS = 'runner_id AS runnerId,login_id AS loginId,agent,model,effort,version,agent_version AS agentVersion,worked,at';
type ProofRow = Omit<EntryProof, 'worked'> & { worked: number };
const proofs = {
  all: read<[], ProofRow>({ name: 'agents.proofs', sql: `SELECT ${PROOF_COLUMNS} FROM entry_proofs` }),
  one: read<[runner: string], ProofRow>({ name: 'agents.proofsOfRunner', sql: `SELECT ${PROOF_COLUMNS} FROM entry_proofs WHERE runner_id=?1` }),
};
const savedModels = read<[], { agent: string; models: string; efforts: string }>({ name: 'agents.savedModels', sql: 'SELECT agent,models,efforts FROM agent_models' });

/** A login whose row is gone, as after a restore onto another server: a value nobody can open, so its entry asks for one. */
const missingLogin = (row: EntryRow): ListLogin => row.loginId === machineLogin(row.agent).id ? machineLogin(row.agent)
  : { id: row.loginId, provider: machineLogin(row.agent).provider, kind: null, name: 'Login to choose again', agent: null, sealedName: `login:${row.loginId}`, version: null, endsAt: null };

const choices = (text: string): TierChoices => JSON.parse(text) as TierChoices;

/** The lists as they stand, for every runner or for one. */
export async function readAgentLists(db: RelationalStore, now: number, runnerId?: string): Promise<AgentLists> {
  const pick = <Row>(definition: { all: { bind(): Bound<Row, 'read'> }; one: { bind(runner: string): Bound<Row, 'read'> } }) =>
    runnerId === undefined ? definition.all.bind() : definition.one.bind(runnerId);
  const [lists, entries, logins, failing, proven, saved] = await readSet(db, pick(listRows), pick(entryRows), pick(loginRows),
    runnerId === undefined ? health.all.bind(now) : health.one.bind(now, runnerId), pick(proofs), savedModels.bind());
  const byId = new Map(logins.map(login => [login.id, login]));
  const entryOf = (row: EntryRow): ListEntry => ({ id: row.id, agent: row.agent, login: byId.get(row.loginId) ?? missingLogin(row), models: choices(row.models), efforts: choices(row.efforts) });
  const server = lists.find(list => list.runnerId === '');
  return {
    revision: server?.revision ?? 0, chosen: server?.chosen === 1,
    entries: entries.filter(row => row.runnerId === '').map(entryOf),
    own: new Map(lists.filter(list => list.runnerId !== '').map(list => [list.runnerId, entries.filter(row => row.runnerId === list.runnerId).map(entryOf)])),
    health: failing.map(row => ({ ...row, probing: row.probing === 1 })),
    proofs: proven.map(row => ({ ...row, worked: row.worked === 1 })),
    saved: new Map(saved.map(row => [row.agent, { models: choices(row.models), efforts: choices(row.efforts) }])),
  };
}
