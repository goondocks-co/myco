/**
 * Session deletion as an accepted job: a deletion deletes only what it has been asked to, in bounded pages,
 * resumes after any interruption, stops for holds, and keeps what others still hold.
 */
import { describe, expect, it, spyOn } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { BLOB_RESERVATION_TTL_MS } from '@myco-server-worker/constants.js';
import { drainObjectReleases } from '@myco-server-worker/core/object-release.js';
import { acquireRecoveryHold, releaseRecoveryHold } from '@myco-server-worker/db/recovery/holds.js';
import { tombstoneSession } from '@myco-server-worker/core/tombstones.js';
import { advanceSessionDeletions, deletionProgress } from '@myco-server-worker/db/sessions/deletion.js';
import { DELETION_PAGE } from '@myco-server-worker/db/sessions/deletion-phases.js';
import { JOB_IMPLEMENTATIONS } from '@myco-server-worker/core/jobs-run.js';
import { runTick, WAKE_INTERVALS } from '@myco-server-worker/core/tick.js';
import { blobOnlyInDeletedSessions } from '@myco-server-worker/db/raw/resources.js';
import { credentialEvents } from '@myco-server-worker/db/credentials/activity.js';
import { machineActivity } from '@myco-server-worker/read/machines.js';
import { ingestEvent } from './helpers/capture.js';
import { searchWords as searchProject } from './helpers/search-fixture.js';
import { plans_pageProjectPlans as pageProjectPlans } from '@myco-server-worker/read/catalog/plans.js';
import { plans_getPlan as getPlan } from '@myco-server-worker/read/catalog/plans.js';
import { sessions_getSession as getSession } from '@myco-server-worker/read/catalog/sessions.js';
import { projectStatistics } from '@myco-server-worker/db/sessions/statistics.js';
import { issueMemberToken } from './helpers/member-token.js';
import { memberAdmitted, membersAdmittedAmong } from '@myco-server-worker/db/raw/resources.js';
import { registerBlob } from './helpers/d1.js';
import { insertFixtureEvents, count, envelope, sqliteEnv, uuid } from './helpers/fixtures.js';
import { drainSessionDeletions } from './helpers/session-deletion.js';
import { changingAtStatement } from './helpers/store-faults.js';

const NOW = BLOB_RESERVATION_TTL_MS + 1_000_000;
const AGED = NOW - BLOB_RESERVATION_TTL_MS - 1;
const SCOPE = { projectId: 'proj_1' };
const S = 's1';

async function rig() {
  const e = sqliteEnv();
  const issued = await issueMemberToken(e.serverEnv.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, NOW);
  const ctx = { projectId: SCOPE.projectId, machineId: 'machine_1', tokenId: issued.tokenId, bodyBytes: 10, now: NOW };
  const send = (over: Record<string, unknown>) => ingestEvent(e.serverEnv.db, ctx, envelope({ sessionId: S, ...over }));
  await send({ eventId: uuid(1), kind: 'session.start', payload: { agent: 'claude-code', startedAt: NOW - 5 } });
  await send({ eventId: uuid(2), kind: 'prompt', payload: { promptId: uuid(20), text: 'hello', origin: 'user' } });
  await send({ eventId: uuid(5), kind: 'plan', payload: { planKey: uuid(50), content: '# p', status: 'active', tags: ['plan'] } });
  return { ...e, send, ctx };
}
type Rig = Awaited<ReturnType<typeof rig>>;
const attach = (e: Rig, n: number, key: string, session = S, at = AGED) => {
  registerBlob(e.sqlite, { projectId: 'proj_1', key, size: 1, receivedAt: at });
  e.sqlite.run(`INSERT INTO attachments (project_id, attachment_id, session_id, event_id, blob_key, media_type, byte_size, created_at, token_id, received_at)
    VALUES ('proj_1', ?, ?, 'e', ?, 'image/png', 1, ?, 't', ?)`, [`att-${n}`, session, key, NOW, NOW]);
};
const key = (n: number) => n.toString(16).padStart(64, 'c');
const accept = (e: Rig, now = NOW) => tombstoneSession(e.serverEnv, SCOPE, S, 'mem_machine_1', now, 'asked');
const job = (e: Rig) => e.sqlite.query('SELECT state,phase,removed FROM session_deletion_jobs').get() as { state: string; phase: string; removed: number };
const stateOf = (e: Rig) => deletionProgress(e.serverEnv.db, 'proj_1', S);

describe('accepting a deletion', () => {
  it('commits the tombstone and a job at once, and hides the session from reads while the job has not run', async () => {
    const e = await rig();
    await e.send({ eventId: uuid(3), kind: 'response', payload: { responseId: uuid(30), promptId: uuid(20), text: 'hi' } });
    const accepted = await accept(e);
    expect(accepted?.state).toBe('running');
    expect(count(e.sqlite, 'session_tombstones')).toBe(1);
    expect(count(e.sqlite, 'session_deletion_jobs')).toBe(1);
    expect(count(e.sqlite, 'plans')).toBeGreaterThan(0);
    expect(count(e.sqlite, 'events')).toBeGreaterThan(0);
    expect(await getSession(e.db, SCOPE, S)).toBeNull();
    expect((await pageProjectPlans(e.db, SCOPE))!.rows).toEqual([]);
    expect(await projectStatistics(e.db, 'proj_1', NOW)).toMatchObject({ state: 'ready', prompts: 0, plans: null });
    await drainSessionDeletions(e.serverEnv, NOW);
    expect(await projectStatistics(e.db, 'proj_1', NOW)).toMatchObject({ state: 'ready', prompts: 0 });
  });

  it('refuses every new event for the session as a tombstoned session does, even while the job is still working', async () => {
    const e = await rig();
    await accept(e);
    const late = await e.send({ eventId: uuid(60), kind: 'prompt', payload: { promptId: uuid(61), text: 'late', origin: 'user' } });
    expect(late.persisted).toBe(false);
    expect(count(e.sqlite, 'events')).toBeGreaterThan(0);
  });

  it('a tombstoned turn card leaves search even before its page runs', async () => {
    const e = await rig();
    e.sqlite.run(`INSERT INTO turn_cards (project_id, session_id, turn_key, state, input_hash, card, signal, records, covered, last_seq, created_at, carded_at)
      VALUES ('proj_1', ?, 'turn-1', 'carded', 'h', ?, 'high', 1, 0, 1, ?, ?)`, [S, JSON.stringify({ prompt: 'searchcanaryword', response: 'searchcanaryword' }), NOW, NOW]);
    expect((await searchProject(e.db, SCOPE, { query: 'searchcanaryword', mode: 'fts' })).hits.length).toBeGreaterThan(0);
    await accept(e);
    expect((await searchProject(e.db, SCOPE, { query: 'searchcanaryword', mode: 'fts' })).hits).toHaveLength(0);
  });
});

describe('a deleted session reads as gone', () => {
  it('its raw events and transcripts are no one\'s to read back the moment its tombstone commits', async () => {
    const e = await rig();
    await e.send({ eventId: uuid(70), kind: 'transcript.segment', payload: { transcriptId: 'tx_raw', baseOffset: 0, length: 1, blob: 'a'.repeat(64), agent: 'claude-code' } }).catch(() => undefined);
    e.sqlite.run(`INSERT OR IGNORE INTO transcripts (project_id, transcript_id, session_id, machine_id, size, segment_count, first_received_at, last_received_at, token_id, prompt_identity_scheme)
      VALUES ('proj_1','tx_raw',?,'machine_1',1,0,0,0,?,'offset-v1')`, [S, e.ctx.tokenId]);
    e.sqlite.run(`INSERT OR IGNORE INTO raw_resources (project_id, kind, resource_id, reference_id, owner_member_id, machine_id, token_id, revision) VALUES ('proj_1','transcript','tx_raw','r1','mem_machine_1','machine_1',?,1)`, [e.ctx.tokenId]);
    expect(await memberAdmitted(e.serverEnv.db, 'proj_1', 'transcript', 'tx_raw', 'mem_machine_1')).toBe(true);
    await accept(e);
    expect(await memberAdmitted(e.serverEnv.db, 'proj_1', 'transcript', 'tx_raw', 'mem_machine_1')).toBe(false);
    expect(await membersAdmittedAmong(e.serverEnv.db, 'proj_1', 'transcript', ['tx_raw'], 'mem_machine_1')).toEqual([]);
  });
});

describe('the deletion job', () => {
  it('removes every derived row of the session, keeps the tombstone and spores, and leaves a neighbouring session whole', async () => {
    const e = await rig();
    const events = DELETION_PAGE * 3;
    insertFixtureEvents(e.sqlite, `WITH RECURSIVE batch(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM batch WHERE i<?)
      INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at)
      SELECT ?, 'bulk-e'||i, ?, ?, CASE WHEN i%4=0 THEN 'session.end' ELSE 'prompt' END,
        'cli', json_object('promptId','bulk-p'||i,'origin','user','text','hello'), 'hash', ?+(i>?), ? FROM batch`,
      [events, SCOPE.projectId, S, e.ctx.tokenId, NOW, events - DELETION_PAGE / 2, NOW]);
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1','neighbour','machine_1','t',0,0)`);
    e.sqlite.run(`INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('a', 'a', 'built-in', 1, 0)`);
    e.sqlite.run(`INSERT INTO spores (project_id, id, agent_id, session_id, prompt_id, observation_type, status, content, agent_line, author, created_at) VALUES ('proj_1','kept','a',?,?,'decision','active','stays','stays','a',?)`, [S, `bulk-p${events - 1}`, NOW]);
    e.sqlite.run(`INSERT INTO spores (project_id, id, agent_id, session_id, observation_type, status, content, agent_line, author, created_at) VALUES ('proj_1','other','a','neighbour','decision','active','stays','stays','a',?)`, [NOW]);
    attach(e, 9, key(9), 'neighbour');
    await accept(e);
    await drainSessionDeletions(e.serverEnv, NOW);
    expect(job(e)).toMatchObject({ state: 'complete', phase: 'complete' });
    expect((await stateOf(e))!.state).toBe('complete');
    for (const table of ['session_prompts', 'session_chunks', 'plans', 'publish_queue', 'events', 'event_refs']) expect({ table, n: count(e.sqlite, table) }).toEqual({ table, n: 0 });
    expect(count(e.sqlite, 'attachments')).toBe(1);
    expect(e.sqlite.query('SELECT id,prompt_id FROM spores ORDER BY id').all()).toEqual([{ id: 'kept', prompt_id: null }, { id: 'other', prompt_id: null }]);
    expect(count(e.sqlite, 'session_tombstones')).toBe(1);
  });

  it('a blob shared with another session stays; one only this session names is released', async () => {
    const e = await rig();
    attach(e, 1, key(1));
    attach(e, 2, key(2));
    attach(e, 3, key(2), 'neighbour');
    await accept(e);
    await drainSessionDeletions(e.serverEnv, NOW);
    expect(e.sqlite.query('SELECT key FROM blobs ORDER BY key').all()).toEqual([{ key: key(2) }]);
  });

  it('a blob held in another Project stays: the same key there is its own registration', async () => {
    const e = await rig();
    e.sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES('proj_2','two',0) ON CONFLICT DO NOTHING");
    attach(e, 1, key(1));
    registerBlob(e.sqlite, { projectId: 'proj_2', key: key(1), size: 1, receivedAt: AGED });
    await accept(e);
    await drainSessionDeletions(e.serverEnv, NOW);
    expect(e.sqlite.query('SELECT project_id FROM blobs ORDER BY project_id').all()).toEqual([{ project_id: 'proj_2' }]);
  });

  it('a young blob waits out the upload grace as a pending candidate, then releases', async () => {
    const e = await rig();
    attach(e, 1, key(1), S, NOW);
    await accept(e);
    await drainSessionDeletions(e.serverEnv, NOW);
    expect(count(e.sqlite, 'blobs')).toBe(1);
    expect(e.sqlite.query('SELECT generation FROM blob_release_candidates').get()).toEqual({ generation: '*' });
    await drainObjectReleases(e.serverEnv, NOW + BLOB_RESERVATION_TTL_MS + 1);
    expect(count(e.sqlite, 'blobs')).toBe(0);
  });

  it('every page leaves the job resumable: the rows and candidates of a page are atomic', async () => {
    const e = await rig();
    for (let n = 0; n < 5; n += 1) attach(e, n, key(n));
    await accept(e);
    const real = e.serverEnv.db.batch.bind(e.serverEnv.db);
    let failed = false;
    const once: RelationalStore = { ...e.serverEnv.db, batch: async (statements) => {
      // Fails the first commit that removes attachments, after everything before it applied: the store rolls the whole batch back.
      if (!failed && statements.length > 3) { failed = true; throw new Error('commit lost'); }
      return real(statements);
    } };
    await advanceSessionDeletions(once, NOW);
    expect(count(e.sqlite, 'attachments')).toBe(5);
    await drainSessionDeletions(e.serverEnv, NOW);
    expect([count(e.sqlite, 'attachments'), count(e.sqlite, 'blobs')]).toEqual([0, 0]);
  });

  it('pauses on a recovery hold, deleting nothing and recording nothing, and finishes once the hold is released, though nobody uses the server', async () => {
    const e = await rig();
    attach(e, 1, key(1));
    await accept(e);
    const before = count(e.sqlite, 'attachments') + count(e.sqlite, 'events');
    // The hold opens after the step read the job and before its commit, and then stands for the next step.
    const racing = changingAtStatement(e.serverEnv.db, 'deletion.proceeds', async () => {
      expect(await acquireRecoveryHold(e.db, 'hold-1', NOW)).toBe(true);
    });
    expect((await advanceSessionDeletions(racing.store, NOW)).changed).toBe(0);
    expect((await advanceSessionDeletions(e.serverEnv.db, NOW)).changed).toBe(0);
    expect(count(e.sqlite, 'attachments') + count(e.sqlite, 'events')).toBe(before);
    expect(count(e.sqlite, 'blob_release_candidates')).toBe(0);
    expect((await stateOf(e))!.pausedBy).toBe('recovery_hold');
    expect(await releaseRecoveryHold(e.db, 'hold-1', NOW + 1, 'closed')).toBe(true);
    let now = NOW + 86_400_000;
    while ((await runTick(e.serverEnv, now, { wake: 'clock' })).state !== 'deep_sleep') now += WAKE_INTERVALS.sleepMs;
    expect(job(e).state).toBe('complete');
    expect(count(e.sqlite, 'blobs')).toBe(0);
    expect((await stateOf(e))!.pausedBy).toBeNull();
  });
});

describe('plans awaiting bounded cleanup', () => {
  it('are gone from the plan lists and direct reads and search, before any job step', async () => {
    const e = await rig();
    for (let n = 0; n < 135; n += 1) await e.send({ eventId: uuid(1000 + n), kind: 'plan', payload: { planKey: uuid(5000 + n), content: `plancanaryword ${n}`, status: 'active', tags: ['plan'] } });
    expect((await pageProjectPlans(e.db, SCOPE))!.rows.length).toBeGreaterThan(0);
    await accept(e);
    expect(count(e.sqlite, 'plans')).toBeGreaterThan(0);
    expect((await pageProjectPlans(e.db, SCOPE))!.rows).toEqual([]);
    const remaining = e.sqlite.query('SELECT plan_key FROM plans LIMIT 1').get() as { plan_key: string };
    expect(await getPlan(e.db, SCOPE, remaining.plan_key)).toBeNull();
    expect((await searchProject(e.db, SCOPE, { query: 'plancanaryword', mode: 'fts' })).hits).toHaveLength(0);
  });
});

describe('activity of a deleted session', () => {
  it('leaves the credential and machine event lists at once, and other sessions stay', async () => {
    const e = await rig();
    await ingestEvent(e.serverEnv.db, e.ctx, envelope({ sessionId: 'other', eventId: uuid(900), kind: 'session.start', payload: { agent: 'codex', startedAt: NOW - 1 } }));
    await accept(e);
    const sessions = (await credentialEvents(e.serverEnv.db, e.ctx.tokenId, { kind: 'unrestricted' }, null, 50)).map(row => row.session_id);
    expect(sessions).toEqual(['other']);
    const machine = await machineActivity(e.serverEnv.db, 'machine_1', { all: true }, { kind: 'unrestricted' });
    expect([...new Set(machine.rows.map(row => row.sessionId))]).toEqual(['other']);
  });
});

describe('the raw read of a blob a deleted session named', () => {
  it('is withheld while only deleted sessions name it, and stays readable while a live one does', async () => {
    const e = await rig();
    attach(e, 1, key(1));
    attach(e, 2, key(2));
    attach(e, 3, key(2), 'neighbour');
    const only = () => blobOnlyInDeletedSessions(e.serverEnv.db, 'proj_1', key(1));
    const shared = () => blobOnlyInDeletedSessions(e.serverEnv.db, 'proj_1', key(2));
    expect([await only(), await shared()]).toEqual([false, false]);
    await accept(e);
    expect([await only(), await shared()]).toEqual([true, false]);
  });
});

describe('a job that cannot step', () => {
  it('does not stop a younger job, and reports the failure until a step succeeds', async () => {
    const e = await rig();
    e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1','younger','machine_1','t',0,0)`);
    attach(e, 1, key(1));
    attach(e, 2, key(2), 'younger');
    await accept(e);
    await tombstoneSession(e.serverEnv, SCOPE, 'younger', 'owner', NOW + 1);
    e.sqlite.run(`CREATE TRIGGER boom BEFORE DELETE ON attachments WHEN OLD.session_id='${S}' BEGIN SELECT RAISE(ABORT,'boom'); END`);
    const log = spyOn(console, 'log');
    try {
      expect(await JOB_IMPLEMENTATIONS['session-deletion']!(e.serverEnv, NOW + 1, 'active')).toMatchObject({ more: true, failure: { code: 'session_deletion_failed' } });
      await drainSessionDeletions(e.serverEnv, NOW + 1);
      expect(log.mock.calls.some(call => String(call[0]).includes('session_deletion_step_failed'))).toBe(true);
    } finally { log.mockRestore(); }
    const state = (session: string) => e.sqlite.query('SELECT state,failure FROM session_deletion_jobs WHERE session_id=?').get(session) as { state: string; failure: string | null };
    expect(state('younger').state).toBe('complete');
    expect(state(S)).toMatchObject({ state: 'running' });
    expect((await deletionProgress(e.serverEnv.db, 'proj_1', S))!.failure?.errorClass).toEqual(expect.any(String));
    expect(await JOB_IMPLEMENTATIONS['session-deletion']!(e.serverEnv, NOW + 2, 'active')).toMatchObject({ more: false, failure: { code: 'session_deletion_failed' } });
    e.sqlite.run('DROP TRIGGER boom');
    await drainSessionDeletions(e.serverEnv, NOW + 2);
    expect(state(S)).toEqual({ state: 'complete', failure: null });
  });

  it('eight that keep failing leave the ones behind them their turn', async () => {
    const e = await rig();
    const sessions = Array.from({ length: 10 }, (_, n) => `stuck_${n}`);
    for (const session of sessions) {
      e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1',?,'machine_1','t',0,0)`, [session]);
      attach(e, sessions.indexOf(session), key(sessions.indexOf(session)), session);
      await tombstoneSession(e.serverEnv, SCOPE, session, 'owner', NOW);
    }
    e.sqlite.run("CREATE TRIGGER boom BEFORE DELETE ON attachments BEGIN SELECT RAISE(ABORT,'boom'); END");
    for (let wake = 0; wake < 2; wake += 1) await advanceSessionDeletions(e.serverEnv.db, NOW + wake);
    e.sqlite.run('DROP TRIGGER boom');
    e.sqlite.run("CREATE TRIGGER boom BEFORE DELETE ON attachments WHEN OLD.session_id NOT IN ('stuck_8','stuck_9') BEGIN SELECT RAISE(ABORT,'boom'); END");
    for (let wake = 2; wake < 30; wake += 1) await advanceSessionDeletions(e.serverEnv.db, NOW + wake);
    expect(e.sqlite.query("SELECT session_id FROM session_deletion_jobs WHERE state='complete' ORDER BY session_id").all()).toEqual([{ session_id: 'stuck_8' }, { session_id: 'stuck_9' }]);
  });
});
