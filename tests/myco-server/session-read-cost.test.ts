/**
 * The session reads a person waits on, and the turn writes a working session makes, cost the same on D1 when a
 * Deployment holds ten times the sessions, or a session ten times the turns; so do the family of a session with that
 * many children in several Projects, and a list naming leads in others; and a session's plans page in order.
 */
import { expect, it } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { commit } from '@myco-server-worker/db/index.js';
import { endTurn, startTurn } from '@myco-server-worker/db/sessions/turns.js';
import {
  sessions_listSessions as listSessions,
  sessions_listSessionsAcross as listSessionsAcross,
} from '@myco-server-worker/read/catalog/sessions.js';
import { familyChildren } from '@myco-server-worker/db/lineage/family.js';
import { listSessionArtifacts } from '@myco-server-worker/read/session-artifacts.js';
import { listCatalogTurns } from '@myco-server-worker/read/document-catalog.js';
import { d1TwoScale, eachUnit, expectTwoScale } from './helpers/two-scale.js';

const NOW = 1_790_000_000_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** Sessions open with a turn running now, beside the history. */
const WORKING = 5;

async function setup(db: RelationalStore) {
  for (const project of ['proj_0', 'proj_1']) await db.prepare('INSERT INTO projects(project_id,name,created_at) VALUES(?,?,1)').bind(project, project).run();
  await eachUnit(db, 0, WORKING, `INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,agent,started_at,working_since,holds_content)
    SELECT 'proj_0','working-'||i,'m_0','mt_0',?3,?3,'codex',?3,?3,1 FROM n`, NOW - MINUTE);
  await db.prepare(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,started_at,ended_at)
    VALUES('proj_0','reported','m_0','mt_0',1,1,1,2),('proj_0','lead','m_0','mt_0',1,1,1,2)`).run();
  await db.prepare("INSERT INTO session_documents(project_id,session_id,state,generation,updated_at) VALUES('proj_0','reported','live',1,1)").run();
}

/**
 * Each unit is one ended session that `lead` started, older than every unit before it, in one of two Projects, an event
 * it stored, one artifact it reported, and one turn of a long session: every tenth of the first 200 used Myco.
 */
async function grow(db: RelationalStore, from: number, to: number) {
  await eachUnit(db, from, to, `INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at,ingest_nonce)
    SELECT 'proj_'||(i%2),'event-'||i,'s-'||i,'mt_0','notification','cli','{}','hash',1,1,'nonce-'||i FROM n`);
  await eachUnit(db, from, to, `INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,agent,branch,launch_parent_session_id,started_at,ended_at,title,holds_content)
    SELECT 'proj_'||(i%2),'s-'||i,'m_'||(i%4),'mt_'||(i%8),?3-(i+1)*?4,?3-(i+1)*?4,'claude-code','main','lead',?3-(i+1)*?4,?3-(i+1)*?4+1,'title '||i,1 FROM n`, NOW, MINUTE);
  await eachUnit(db, from, to, `INSERT INTO sessions(project_id,session_id,created_by_token_id,first_received_at,last_received_at,started_at,ended_at)
    SELECT 'proj_'||(i%2),'empty-'||i,'mt_0',?3,?3,?3,?3 FROM n`, NOW);
  await eachUnit(db, from, to, `INSERT INTO session_artifacts(project_id,id,session_id,kind,artifact_id,url,author,reported_at)
    SELECT 'proj_0','artifact-'||i,CASE WHEN i%2=0 THEN 'reported' ELSE 's-'||i END,'pr','pr-'||i,'https://example.test/pr/'||i,'mem_1',i FROM n`);
  await eachUnit(db, from, to, `INSERT INTO session_prompts(project_id,session_id,generation,prompt_id,turn_key,ord,origin,created_at)
    SELECT 'proj_0','reported',1,'turn-'||i,'turn-'||i,i,'user',i FROM n`);
  await eachUnit(db, from, Math.min(to, 200), `UPDATE session_prompts SET myco_calls=1 WHERE session_id='reported' AND prompt_id IN (SELECT 'turn-'||i FROM n WHERE i%10=0)`);
}

const window = { window: 'activity' as const, since: NOW - 15 * MINUTE, now: NOW, state: 'open' as const, fidelity: 'any' as const };

it('pages, windows and turns a session at the same D1 cost as the Deployment\'s sessions grow', async () => {
  const costs = await d1TwoScale({
    sizes: [300, 3_000],
    setup,
    grow,
    cases: [
      { name: 'session page', run: async (db) => expect((await listSessions(db, { projectId: 'proj_0' }, { limit: 50, fidelity: 'any' })).rows).toHaveLength(50) },
      { name: 'session page past a cursor', run: async (db, { store, restart }) => {
        const first = await listSessions(store, { projectId: 'proj_0' }, { limit: 50, fidelity: 'any' });
        restart();
        const next = await listSessions(db, { projectId: 'proj_0' }, { limit: 50, cursor: first.cursor!, fidelity: 'any' });
        expect(next.rows).toHaveLength(50);
        expect(next.rows.some((row) => first.rows.some((seen) => seen.sessionId === row.sessionId))).toBe(false);
      } },
      { name: 'sessions of every Project, naming leads in others', run: async (db) => {
        const { rows } = await listSessionsAcross(db, { kind: 'unrestricted' }, { limit: 50, fidelity: 'any' });
        expect(rows.filter((row) => row.projectId === 'proj_1' && row.startedBy !== null).map((row) => row.startedBy)[0]).toEqual({ outside: false, projectId: 'proj_0', sessionId: 'lead' });
      } },
      { name: 'first and last children of a lead, across Projects', run: async (db) => {
        const page = async (from: { at: number; sessionId: string; projectId: string } | null) =>
          (await familyChildren(db, { kind: 'unrestricted' }, { project: 'proj_0', parent: 'lead', quiet: null, limit: 20, from })).map((child) => child.project_id);
        expect(new Set(await page(null))).toEqual(new Set(['proj_0', 'proj_1']));
        expect(await page({ at: NOW - 3 * MINUTE, sessionId: 's-2', projectId: 'proj_0' })).toEqual(['proj_0', 'proj_1']);
      } },
      { name: 'reported artifacts page', run: async (db, { store, restart }) => {
        const first = await listSessionArtifacts(store, { projectId: 'proj_0' }, 'reported', { limit: 2 });
        restart();
        await listSessionArtifacts(db, { projectId: 'proj_0' }, 'reported', { limit: 2 });
        const next = await listSessionArtifacts(db, { projectId: 'proj_0' }, 'reported', { limit: 2, cursor: first!.cursor! });
        expect(next!.rows).toHaveLength(2);
      } },
      { name: 'turns of one tool past a cursor', run: async (db, { store, restart }) => {
        const mine = { origins: ['user'], filter: 'myco' as const, limit: 10 };
        const first = await listCatalogTurns(store, { projectId: 'proj_0' }, 'reported', mine);
        restart();
        const next = await listCatalogTurns(db, { projectId: 'proj_0' }, 'reported', { ...mine, cursor: first.cursor! });
        expect([first, next].map(page => page.rows.map(row => row.promptId))).toEqual([0, 10].map(at => Array.from({ length: 10 }, (_, i) => `turn-${(at + i) * 10}`)));
        expect(next.cursor).toBeNull();
      } },
      { name: 'sessions working now', run: async (db) => {
        const open = await listSessions(db, { projectId: 'proj_0' }, window);
        expect(open.rows.filter((row) => row.sessionId.startsWith('working-'))).toHaveLength(WORKING);
        await listSessionsAcross(db, { kind: 'unrestricted' }, window);
      } },
      { name: 'turn start and end', run: async (db, { scale, store, restart }) => {
        // A session received a day ago, outside the working window, and the turn-end event this request stored.
        const session = `turning-${scale}`;
        await store.prepare(`INSERT INTO sessions(project_id,session_id,machine_id,created_by_token_id,first_received_at,last_received_at,agent,started_at)
          VALUES('proj_0',?1,'m_0','mt_0',?2,?2,'codex',?2)`).bind(session, NOW - DAY).run();
        await store.prepare(`INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at,ingest_nonce)
          VALUES('proj_0',?1,?2,'mt_0','turn','cli','{}','hash',?3,?3,?4)`).bind(`end-${scale}`, session, NOW, `nonce-end-${scale}`).run();
        restart();
        await commit(db, startTurn({ projectId: 'proj_0', sessionId: session, machineId: 'm_0', at: NOW }));
        await commit(db, endTurn({ projectId: 'proj_0', sessionId: session, eventId: `end-${scale}`, endedAt: NOW + 1, nonce: `nonce-end-${scale}` }));
        expect(await store.prepare('SELECT working_since, last_turn_end_at FROM sessions WHERE project_id = ? AND session_id = ?').bind('proj_0', session).first())
          .toEqual({ working_since: null, last_turn_end_at: NOW + 1 });
      } },
    ],
    // Every case runs once first, so both sizes measure requests that are not the first of their kind.
    warm: true,
  });
  expectTwoScale(costs);
  for (const turn of costs.filter((cost) => cost.name === 'turn start and end')) {
    expect(Math.min(...turn.writes), 'the turn opened and closed').toBeGreaterThan(0);
  }
}, 180_000);
