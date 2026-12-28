/**
 * The session list across Projects, what a Project holds, and the repositories machines could not capture: paging that
 * never skips or repeats a row, `building` instead of a false zero, and only the Projects a reader may see.
 */
import { describe, expect, it } from 'bun:test';
import { listUncaptured } from '@myco-server-worker/db/sessions/uncaptured-roots.js';
import { projectStatistics } from '@myco-server-worker/db/sessions/statistics.js';
import { catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';
import { archiveProject } from '@myco-server-worker/db/storage/s2a3.js';
import {
  sessions_listSessionSummaries as listSessionSummaries,
  sessions_listSessionSummariesAcross as listAcross,
} from '@myco-server-worker/read/catalog/sessions.js';
import { MEMBER_TOKEN_TTL_MS } from '@myco-server-worker/constants.js';
import { issueMemberToken } from './helpers/member-token.js';
import { sqliteEnv } from './helpers/fixtures.js';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

function rig() {
  const e = sqliteEnv();
  const session = (project: string, id: string, over: { at?: number; endedAt?: number | null; agent?: string; occurredAt?: number; content?: boolean } = {}) => {
    const at = over.at ?? NOW;
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at, agent, started_at, ended_at, occurred_started_at, holds_content)
      VALUES (?, ?, 'm1', 'tok_1', ?, ?, ?, ?, ?, ?, ?)`, [project, id, at, at, over.agent ?? 'claude-code', at, over.endedAt === undefined ? at : over.endedAt, over.occurredAt ?? null, Number(over.content ?? true)]);
  };
  const document = (project: string, id: string, prompts: number, toolCalls: number, state = 'live') =>
    e.sqlite.run(`INSERT INTO session_documents (project_id, session_id, state, generation, prompts, tool_calls, user_prompts, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?, 1)`, [project, id, state, prompts, toolCalls, prompts]);
  const attachment = (project: string, session: string, id: string) =>
    e.sqlite.run(`INSERT INTO attachments (project_id, attachment_id, session_id, event_id, blob_key, media_type, byte_size, created_at, token_id, received_at) VALUES (?, ?, ?, ?, 'b', 'image/png', 1, 1, 't', 1)`, [project, id, session, id]);
  const plan = (project: string, key: string, session: string) =>
    e.sqlite.run(`INSERT INTO plans (project_id, plan_key, session_id, event_id, machine_id, content, content_hash, status, created_at, updated_at, token_id, received_at) VALUES (?, ?, ?, 'ep', 'm1', '- [ ] a', 'h', 'active', 1, 1, 't', 1)`, [project, key, session]);
  const tombstone = (project: string, session: string) =>
    e.sqlite.run(`INSERT INTO session_tombstones (project_id, session_id, reason, created_at, created_by) VALUES (?, ?, NULL, ?, 'mem_1')`, [project, session, NOW]);
  return { ...e, session, document, attachment, plan, tombstone };
}

describe('the session list across Projects', () => {
  it('never skips or repeats a row when sessions arrive between two pages', async () => {
    const r = rig();
    for (const id of ['a', 'b', 'c']) r.session('proj_1', id, { at: NOW - 100 });
    const first = await listAcross(r.db, { kind: 'unrestricted' }, { limit: 2 }, NOW);
    r.session('proj_2', 'newer', { at: NOW });
    r.session('proj_2', 'same-instant', { at: NOW - 100 });
    const rest = await listAcross(r.db, { kind: 'unrestricted' }, { limit: 50, cursor: first.cursor! }, NOW);
    expect(first.rows.map(row => row.sessionId)).toEqual(['c', 'b']);
    expect(rest.rows.map(row => row.sessionId)).toEqual(['a']);
  });

  it('keeps what each view always showed: no deleted session, archived Projects out of the all-Projects view, imported sessions in, a named Project in', async () => {
    const r = rig();
    r.session('proj_1', 'live');
    r.session('proj_1', 'deleted');
    r.tombstone('proj_1', 'deleted');
    r.session('proj_1', 'imported', { occurredAt: NOW - DAY });
    r.session('proj_2', 'archived');
    await archiveProject(r.db, 'proj_2', 'mem_1', NOW);
    const ids = (rows: readonly { sessionId: string }[]) => rows.map(row => row.sessionId);
    expect(ids((await listAcross(r.db, { kind: 'unrestricted' }, {}, NOW)).rows)).toEqual(['live', 'imported']);
    expect(ids((await listAcross(r.db, { kind: 'named', projectIds: ['proj_1', 'proj_2'] }, {}, NOW)).rows).sort()).toEqual(['archived', 'imported', 'live']);
    expect(ids((await listSessionSummaries(r.db, { projectId: 'proj_1' }, {}, NOW)).rows)).toEqual(['live', 'imported']);
  });
});

describe('what a Project holds', () => {
  it('says building, never zero, until every row has been counted, and counts each once when writes land meanwhile', async () => {
    const r = rig();
    for (let i = 0; i < 120; i += 1) { r.session('proj_1', `s${i}`, { endedAt: i < 3 ? null : NOW }); r.document('proj_1', `s${i}`, 1, 2); }
    r.sqlite.exec(`DELETE FROM session_statistics; DELETE FROM project_session_days;
      UPDATE project_session_counts SET open_sessions = 0, prompts = 0, tool_calls = 0;
      UPDATE projection_catchup SET done = 0, after_key = '[]', frontier = NULL WHERE projection = 'project_statistics'`);
    expect(await projectStatistics(r.db, 'proj_1', NOW)).toEqual({ state: 'building' });
    await catchUpProjections(r.db, { budget: { calls: 8, wallMs: 60_000 }, clock: () => NOW });
    expect(await projectStatistics(r.db, 'proj_1', NOW)).toEqual({ state: 'building' });
    r.session('proj_1', 'during');
    r.document('proj_1', 'during', 10, 20);
    while ((await catchUpProjections(r.db, { budget: { calls: 1_000, wallMs: 60_000 }, clock: () => NOW })).more);
    expect(await projectStatistics(r.db, 'proj_1', NOW)).toMatchObject({ state: 'ready', sessions: 121, openSessions: 3, prompts: 130, toolCalls: 260 });
  });
});

describe('the repositories machines could not capture', () => {
  it('pages ties by machine and root without skipping or repeating one, a member\'s own, from machines in contact alone', async () => {
    const r = rig();
    for (const id of ['mem_a', 'mem_b']) r.sqlite.run(`INSERT INTO members (id, role, created_at) VALUES (?, 'member', 1)`, [id]);
    r.sqlite.run("INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES('m1','mem_a',1),('m2','mem_a',1),('m_former','mem_a',1)");
    for (const machineId of ['m1', 'm2']) await issueMemberToken(r.db, { memberId: 'mem_a', machineId }, NOW);
    await issueMemberToken(r.db, { memberId: 'mem_a', machineId: 'm_former' }, NOW - MEMBER_TOKEN_TTL_MS);
    const root = (machine: string, key: string, member: string, seen: number) => r.sqlite.run(`INSERT INTO uncaptured_roots
      (machine_id, root_key, member_id, label, remote, reason, misses, held, first_seen_at, last_seen_at) VALUES (?, ?, ?, 'repo', NULL, 'no_remote', 1, 'held', 1, ?)`, [machine, key, member, seen]);
    root('m2', 'k1', 'mem_a', 100); root('m1', 'k2', 'mem_a', 100); root('m1', 'k1', 'mem_a', 100); root('m1', 'k3', 'mem_b', 50); root('m_former', 'k4', 'mem_a', 200);
    const walk = async () => {
      const seen: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await listUncaptured(r.db, { memberId: 'mem_a', admitted: { kind: 'unrestricted' }, now: NOW }, cursor === undefined ? {} : { cursor });
        seen.push(...page.rows.map(row => `${row.machineId}/${row.rootKey}`));
        cursor = page.cursor ?? undefined;
      } while (cursor !== undefined);
      return seen;
    };
    expect(await walk()).toEqual(['m2/k1', 'm1/k2', 'm1/k1']);
    await issueMemberToken(r.db, { memberId: 'mem_a', machineId: 'm_former' }, NOW);
    expect(await walk()).toEqual(['m_former/k4', 'm2/k1', 'm1/k2', 'm1/k1']);
  });

  it('says a Project is archived only where the reader may see that Project, whether it holds the remote or the machine was told to join it', async () => {
    const r = rig();
    await issueMemberToken(r.db, { memberId: 'mem_machine_1', machineId: 'm1' }, NOW);
    r.sqlite.run("INSERT INTO machine_claims(machine_id,member_id,claimed_at) VALUES('m1','mem_machine_1',1)");
    r.sqlite.run("INSERT INTO projects(project_id,name,created_at,archived_at) VALUES('held','h',1,1),('told','t',1,1)");
    r.sqlite.run("INSERT INTO project_remotes(remote,project_id,first_seen_at) VALUES('github.com/acme/held','held',1)");
    r.sqlite.run(`INSERT INTO machine_settings(machine_id,leaf,value,updated_at,updated_by) VALUES('m1','capture.connect_roots','{"k-told":"told"}',1,'mem_machine_1')`);
    for (const [key, remote] of [['k-held', 'github.com/Acme/Held'], ['k-told', null]]) r.sqlite.run(`INSERT INTO uncaptured_roots(machine_id,root_key,member_id,label,remote,reason,first_seen_at,last_seen_at)
      VALUES('m1',?,'mem_machine_1','repo',?,'archived',1,1)`, [key!, remote!]);
    const reasons = async (...projectIds: string[]) => Object.fromEntries((await listUncaptured(r.db, { memberId: 'mem_machine_1', admitted: { kind: 'named', projectIds }, now: NOW })).rows.map(row => [row.rootKey, row.reason]));
    expect(await reasons('held', 'told')).toEqual({ 'k-held': 'archived', 'k-told': 'archived' });
    expect(await reasons('held')).toEqual({ 'k-held': 'archived', 'k-told': 'refused' });
    expect(await reasons('told')).toEqual({ 'k-held': 'refused', 'k-told': 'archived' });
    // With the connection cleared, nothing says which Project it was.
    r.sqlite.run("UPDATE machine_settings SET value='{}'");
    expect(await reasons('held', 'told')).toEqual({ 'k-held': 'archived', 'k-told': 'refused' });
  });
});
