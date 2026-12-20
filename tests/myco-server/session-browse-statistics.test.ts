/**
 * The session list across Projects, what a Project holds, and the repositories machines could not capture: paging that
 * never skips or repeats a row, counters that agree with the rows they summarise, `building` instead of a false zero,
 * and the live state every list reads. What these reads cost as history grows is `polled-reads-cost.test.ts`.
 */
import { describe, expect, it } from 'bun:test';
import { SETTLED_SESSION_CONTENT_STEPS } from '@myco-server-worker/db/schema-steps-settled-session-content.js';
import { activity_activityFeed as activityFeed } from '@myco-server-worker/read/catalog/activity.js';
import { catchUpProjections } from '@myco-server-worker/db/projections/catchup.js';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';
import { SESSION_CONTENT_STEPS } from '@myco-server-worker/db/schema-steps-session-content.js';
import { projectStatistics } from '@myco-server-worker/db/sessions/statistics.js';
import { decodeUncapturedCursor, listUncaptured } from '@myco-server-worker/db/sessions/uncaptured-roots.js';
import { archiveProject } from '@myco-server-worker/db/storage/s2a3.js';
import { sessionQuietBefore } from '@myco-server-worker/core/session-quiet.js';
import { ingestEvent } from './helpers/capture.js';
import { sqliteRelationalStore } from '@myco-server-worker/platform/bun/sqlite.js';
import {
  sessions_getSession as getSession,
  sessions_listSessionSummaries as listSessionSummaries,
  sessions_listSessionSummariesAcross as listAcross,
} from '@myco-server-worker/read/catalog/sessions.js';
import { MEMBER_TOKEN_TTL_MS } from '@myco-server-worker/constants.js';
import { issueMemberToken } from './helpers/member-token.js';
import { envelope, sqliteEnv, uuid } from './helpers/fixtures.js';
import { schemaSqlite } from './helpers/schema-image.js';

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const MINUTE = 60_000;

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

async function catchUp(db: Parameters<typeof catchUpProjections>[0]): Promise<void> {
  for (let i = 0; i < 20 && (await catchUpProjections(db, { clock: () => NOW })).more; i += 1);
}

describe('the session list across Projects', () => {
  it('lists a start and end only after content arrives and keeps the direct link readable', async () => {
    const r = rig();
    const scope = { projectId: 'proj_1' };
    const { tokenId } = await issueMemberToken(r.db, { memberId: 'mem_machine_1', machineId: 'm1' }, NOW);
    const send = (id: number, kind: string, payload: Record<string, unknown>) => ingestEvent(
      r.db, { ...scope, tokenId, machineId: 'm1', now: NOW, bodyBytes: 100 },
      envelope({ sessionId: 'resume', eventId: uuid(id), createdAt: NOW, kind, payload }));
    const lists = async () => Promise.all([
      listSessionSummaries(r.db, scope, {}, NOW),
      listAcross(r.db, { kind: 'unrestricted' }, {}, NOW),
      listAcross(r.db, { kind: 'unrestricted' }, { window: 'activity', since: NOW - MINUTE }, NOW),
    ]).then(pages => pages.map(page => page.rows.map(row => row.sessionId)));
    await send(1, 'session.start', { agent: 'claude-code', startedAt: NOW });
    await send(2, 'session.end', { endedAt: NOW });
    expect(await lists()).toEqual([[], [], []]);
    expect(await projectStatistics(r.db, scope.projectId, NOW)).toMatchObject({ sessions: 0, sessionsLast7d: 0 });
    expect(await getSession(r.db, scope, 'resume', NOW)).toMatchObject({ sessionId: 'resume' });
    await send(3, 'response', { responseId: uuid(4), text: 'a reply without a prompt' });
    expect(await lists()).toEqual([['resume'], ['resume'], ['resume']]);
    expect(await projectStatistics(r.db, scope.projectId, NOW)).toMatchObject({ sessions: 1, sessionsLast7d: 1 });
    r.sqlite.run(`INSERT INTO transcripts(project_id,transcript_id,session_id,machine_id,size,first_received_at,last_received_at,token_id)
      VALUES ('proj_1','tx_prior','registered-first','m1',10,1,1,'tok_1')`);
    r.session('proj_1', 'registered-first', { content: false });
    expect((await listSessionSummaries(r.db, scope, {}, NOW)).rows.map(row => row.sessionId)).toContain('registered-first');
  });

  it('catches up settled empty transcripts and stale activity after the session admission upgrade', async () => {
    const step = SESSION_CONTENT_STEPS[0]!;
    const sqlite = schemaSqlite({ through: step.version - 1 });
    try {
      for (const id of ['transcript', 'queued', 'published', 'planned', 'empty']) sqlite.run(
        `INSERT INTO sessions(project_id,session_id,created_by_token_id,first_received_at,last_received_at) VALUES('proj_1',?,'t',1,1)`, [id]);
      sqlite.exec(`INSERT INTO transcripts(project_id,transcript_id,session_id,machine_id,size,first_received_at,last_received_at,token_id)
        VALUES ('proj_1','tx_prior','transcript','m1',10,1,1,'t');
        INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at)
        VALUES ('proj_1','e','queued','t','response','cli','{}','h',1,1);
        INSERT INTO session_documents(project_id,session_id,state,replies,updated_at)
        VALUES ('proj_1','published','live',1,1),('proj_1','empty','convert',0,1);
        INSERT INTO session_documents(project_id,session_id,state,plans,updated_at) VALUES ('proj_1','planned','live',1,1);`);
      for (const sql of step.statements) sqlite.exec(sql);
      expect(sqlite.query('SELECT session_id, holds_content FROM sessions ORDER BY session_id').all()).toEqual([
        { session_id: 'empty', holds_content: 0 }, { session_id: 'planned', holds_content: 1 }, { session_id: 'published', holds_content: 1 },
        { session_id: 'queued', holds_content: 1 }, { session_id: 'transcript', holds_content: 1 },
      ]);
      sqlite.exec(`INSERT INTO transcript_publication(project_id,session_id,transcript_id,generation,published_offset,record_scheme,parser_version,updated_at)
        VALUES ('proj_1','transcript','tx_prior',1,10,'legacy',1,1);
        UPDATE session_documents SET due_at=NULL WHERE session_id='transcript'`);
      for (const { version, statements } of SCHEMA_STEPS) if (version >= SETTLED_SESSION_CONTENT_STEPS[0]!.version) for (const sql of statements) sqlite.exec(sql);
      const db = sqliteRelationalStore(sqlite);
      expect(await projectStatistics(db, 'proj_1', 1)).toEqual({ state: 'building' });
      await catchUp(db);
      expect(await projectStatistics(db, 'proj_1', 1)).toMatchObject({ state: 'ready', sessions: 3, openSessions: 3, sessionsLast7d: 3 });
      expect((await activityFeed(db, { projectId: 'proj_1' }))?.items.map(item => item.id).sort()).toEqual(['planned', 'published', 'queued']);
    } finally { sqlite.close(); }
  });

  it('orders by the instant, the Project and the id, and pages one row at a time without skipping or repeating a tie', async () => {
    const r = rig();
    for (const project of ['proj_1', 'proj_2']) for (const id of ['a', 'b']) r.session(project, id);
    r.session('proj_1', 'older', { at: NOW - 10 });
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listAcross(r.db, { kind: 'unrestricted' }, { limit: 1, ...(cursor === undefined ? {} : { cursor }) }, NOW);
      seen.push(...page.rows.map(row => `${row.projectId}/${row.sessionId}`));
      cursor = page.cursor ?? undefined;
    } while (cursor !== undefined);
    expect(seen).toEqual(['proj_2/b', 'proj_2/a', 'proj_1/b', 'proj_1/a', 'proj_1/older']);
  });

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

  it('reads nothing for a cursor from before the list ordered by the Project first', async () => {
    const r = rig();
    r.session('proj_1', 'a');
    expect(await listAcross(r.db, { kind: 'unrestricted' }, { cursor: `p1:${NOW}:proj_1:a` }, NOW)).toEqual({ rows: [], cursor: null });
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

  it('reads a session as live while heard from within the idle close or resumed after its end, as ended once quiet past it with no end sent, alike in every list', async () => {
    const r = rig();
    const quietBefore = await sessionQuietBefore(r.serverEnv, NOW);
    r.session('proj_1', 'talking', { at: NOW - MINUTE, endedAt: null });
    r.session('proj_1', 'ended', { at: NOW - MINUTE });
    r.session('proj_1', 'quiet', { at: quietBefore, endedAt: null });
    r.session('proj_1', 'resumed', { at: NOW - 2 * MINUTE, endedAt: NOW - DAY });
    r.sqlite.run(`UPDATE sessions SET started_at = ?, working_since = ? WHERE session_id = 'resumed'`, [NOW - 2 * DAY, NOW - 4 * 60 * MINUTE]);
    const read = async (state?: 'open' | 'ended') => (await listSessionSummaries(r.db, { projectId: 'proj_1' }, { state, quietBefore }, NOW)).rows.map(row => [row.sessionId, row.live, row.liveUntil]);
    const open = [['talking', true, 2 * NOW - MINUTE - quietBefore], ['resumed', true, 2 * NOW - 2 * MINUTE - quietBefore]], ended = [['ended', false, null], ['quiet', false, null]];
    expect({ all: await read(), open: await read('open'), ended: await read('ended') }).toEqual({ all: [open[0], ended[0], ended[1], open[1]], open, ended });
    const across = async (filters: { state?: 'open'; since?: number }) => (await listAcross(r.db, { kind: 'unrestricted' }, { ...filters, window: 'activity', quietBefore }, NOW)).rows.map(row => row.sessionId);
    expect({ liveNow: await across({ state: 'open' }), today: await across({ since: NOW - 60 * MINUTE }) }).toEqual({ liveNow: ['talking', 'resumed'], today: ['talking', 'ended', 'resumed'] });
    for (const [id, at] of [['e_old', NOW - 2 * DAY], ['e_back', NOW - 40 * MINUTE], ['e_later', NOW - 5 * MINUTE]] as const)
      r.sqlite.run(`INSERT INTO events (project_id, event_id, session_id, token_id, kind, channel, payload, envelope_hash, created_at, received_at)
        VALUES ('proj_1', ?, 'resumed', 'tok_1', 'session.start', 'live', '{}', ?, ?, ?)`, [id, id, at, at]);
    const resumed = (await listAcross(r.db, { kind: 'unrestricted' }, { since: NOW - 60 * MINUTE, window: 'activity', quietBefore }, NOW)).rows.find(row => row.sessionId === 'resumed');
    expect(resumed?.activeFrom).toBe(NOW - 40 * MINUTE);
    expect(await getSession(r.db, { projectId: 'proj_1' }, 'quiet', NOW, quietBefore)).toMatchObject({ endedAt: quietBefore, live: false, liveUntil: null });
  });
});

describe('what a Project holds', () => {
  it('counts sessions, open sessions, days, prompts, tool calls, plans and attachments from rows on every source change', async () => {
    const r = rig();
    r.session('proj_1', 'open', { endedAt: null });
    r.document('proj_1', 'open', 2, 3);
    r.session('proj_1', 'ended');
    r.document('proj_1', 'ended', 4, 5);
    r.session('proj_1', 'old', { at: NOW - 30 * DAY });
    r.session('proj_1', 'occurred-old', { occurredAt: NOW - 30 * DAY });
    r.session('proj_2', 'elsewhere', { endedAt: null });
    r.attachment('proj_1', 'open', 'a1');
    r.attachment('proj_1', 'open', 'a2');
    r.plan('proj_1', 'plan-1', 'open');
    const read = () => projectStatistics(r.db, 'proj_1', NOW);
    expect(await read()).toEqual({ state: 'ready', sessions: 4, openSessions: 1, sessionsLast7d: 2, prompts: 6, toolCalls: 8, plans: 1, attachments: 2, lastActivityAt: NOW });

    r.sqlite.run(`UPDATE sessions SET ended_at = ? WHERE project_id = 'proj_1' AND session_id = 'open'`, [NOW]);
    r.sqlite.run(`UPDATE session_documents SET prompts = 7, tool_calls = 1 WHERE project_id = 'proj_1' AND session_id = 'open'`);
    r.sqlite.run(`DELETE FROM attachments WHERE project_id = 'proj_1' AND attachment_id = 'a2'`);
    expect(await read()).toMatchObject({ openSessions: 0, prompts: 11, toolCalls: 6, attachments: 1 });

    r.sqlite.run(`UPDATE session_documents SET state = 'convert' WHERE project_id = 'proj_1' AND session_id = 'open'`);
    expect(await read()).toMatchObject({ prompts: 4, toolCalls: 5 });
    r.sqlite.run(`UPDATE session_documents SET state = 'live' WHERE project_id = 'proj_1' AND session_id = 'open'`);

    r.tombstone('proj_1', 'open');
    expect(await read()).toMatchObject({ sessions: 3, openSessions: 0, sessionsLast7d: 1, prompts: 4, toolCalls: 5, attachments: 0 });
  });

  it('counts the seven UTC days through today, however late in the day it is read', async () => {
    const r = rig();
    const dayStart = Math.floor(NOW / DAY) * DAY;
    r.session('proj_1', 'six-days-ago', { at: dayStart - 6 * DAY });
    r.session('proj_1', 'seven-days-ago', { at: dayStart - 7 * DAY + 1 });
    expect(await projectStatistics(r.db, 'proj_1', dayStart + DAY - 1)).toMatchObject({ sessionsLast7d: 1 });
  });

  it('counts an attachment that arrives before its document, and a session whose document arrives later', async () => {
    const r = rig();
    r.session('proj_1', 's');
    r.attachment('proj_1', 's', 'a');
    expect(await projectStatistics(r.db, 'proj_1', NOW)).toMatchObject({ prompts: 0, attachments: 1 });
    r.document('proj_1', 's', 3, 1);
    expect(await projectStatistics(r.db, 'proj_1', NOW)).toMatchObject({ prompts: 3, toolCalls: 1, attachments: 1 });
  });

  it('says building, never zero, until existing rows have been counted, and counts each once when writes land during the catch-up', async () => {
    const r = rig();
    for (let i = 0; i < 120; i += 1) { r.session('proj_1', `s${i}`, { endedAt: i < 3 ? null : NOW }); r.document('proj_1', `s${i}`, 1, 2); }
    r.attachment('proj_1', 's0', 'a');
    r.sqlite.run(`DELETE FROM session_statistics`);
    r.sqlite.run(`DELETE FROM session_attachment_counts`);
    r.sqlite.run(`UPDATE project_session_counts SET open_sessions = 0, prompts = 0, tool_calls = 0, attachments = 0`);
    r.sqlite.run(`DELETE FROM project_session_days`);
    r.sqlite.run(`UPDATE projection_catchup SET done = 0, after_key = '[]', frontier = NULL WHERE projection = 'project_statistics'`);
    expect(await projectStatistics(r.db, 'proj_1', NOW)).toEqual({ state: 'building' });

    await catchUpProjections(r.db, { budget: { calls: 8, wallMs: 60_000 }, clock: () => NOW });
    expect(await projectStatistics(r.db, 'proj_1', NOW)).toEqual({ state: 'building' });
    r.session('proj_1', 'during');
    r.document('proj_1', 'during', 10, 20);
    r.sqlite.run(`UPDATE sessions SET ended_at = NULL WHERE project_id = 'proj_1' AND session_id = 's100'`);
    await catchUp(r.db);

    expect(await projectStatistics(r.db, 'proj_1', NOW)).toMatchObject({ state: 'ready', sessions: 121, openSessions: 4, prompts: 130, toolCalls: 260, attachments: 1 });

    r.sqlite.run(`UPDATE projection_catchup SET done = 0, after_key = '[]', frontier = NULL WHERE projection = 'project_statistics'`);
    await catchUp(r.db);
    expect(await projectStatistics(r.db, 'proj_1', NOW)).toMatchObject({ state: 'ready', sessions: 121, openSessions: 4, prompts: 130, toolCalls: 260, attachments: 1 });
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

  it('refuses a cursor it did not issue', async () => {
    expect(decodeUncapturedCursor('p1:1:proj:id')).toBeNull();
    expect(decodeUncapturedCursor('u1:notanumber:m:r')).toBeNull();
    expect(decodeUncapturedCursor('u1:5:machine%3Awith%3Acolon:root')).toEqual({ lastSeenAt: 5, machineId: 'machine:with:colon', rootKey: 'root' });
  });
});
