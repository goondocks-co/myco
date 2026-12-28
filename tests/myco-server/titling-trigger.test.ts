/**
 * A projected session end records a title request and dispatches nothing as it
 * arrives: the end hook sends the transcript bytes the end closes after it. The
 * wake cycle dispatches the request once the session has sent nothing for the
 * settle window and its publisher has caught up with every byte it holds, queueing a `title-summary` run
 * for a worker that calls back to the Deployment's origin.
 */
import { titleReadySessions } from '@myco-server-worker/core/titling.js';
import { SESSION_END_SETTLE_MS } from '@myco-server-worker/constants.js';
import { serverEnvFromBindings } from '@myco-server-worker/platform/cloudflare/env.js';
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { issueMemberToken } from './helpers/member-token.js';
import { envelope, memberPost, publishFixture, sqliteEnv, uuid } from './helpers/fixtures.js';

describe('the events route', () => {
  it('dispatches no title as an end arrives, and one for its request once the session has settled, whatever a replay or a conflicting end sends', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const post = async (over: Record<string, unknown>) => (await worker.fetch(memberPost(t.token, envelope(over)), e.env, e.deferred)).json() as Promise<Record<string, unknown>>;
    const env = { ...serverEnvFromBindings(e.env), origin: 'https://s' };

    expect((await post({ eventId: uuid(1), kind: 'session.start', payload: { agent: 'claude-code', startedAt: 1_000 } })).persisted).toBe(true);
    expect((await post({ eventId: uuid(2), kind: 'prompt', payload: { promptId: uuid(20), text: 'hi', origin: 'user' } })).persisted).toBe(true);
    expect(await post({ eventId: uuid(3), kind: 'session.end', createdAt: 5_000, payload: { endedAt: 5_000 } })).toEqual({ persisted: true, projected: true });
    expect(await post({ eventId: uuid(3), kind: 'session.end', createdAt: 5_000, payload: { endedAt: 5_000 } })).toEqual({ persisted: true, duplicate: true });
    expect((await post({ eventId: uuid(3), kind: 'session.end', createdAt: 5_000, payload: { endedAt: 5_500 } })).code).toBe('event_id_conflict');
    // The one end that projected leaves a wake behind and no dispatch; a replay and a conflicting end leave nothing.
    expect(e.deferred.pending).toHaveLength(1);
    await e.deferred.settle();
    expect(e.sqlite.query(`SELECT count(*) AS n FROM agent_runs`).get()).toEqual({ n: 0 });
    await publishFixture(e);
    const received = (e.sqlite.query(`SELECT last_received_at AS at FROM sessions WHERE session_id = 'sess_1'`).get() as { at: number }).at;
    expect(e.sqlite.query(`SELECT titled_at FROM sessions WHERE session_id = 'sess_1'`).get()).toEqual({ titled_at: null });

    expect(await titleReadySessions(env, received + SESSION_END_SETTLE_MS - 1)).toBe(0);
    expect(await titleReadySessions(env, received + SESSION_END_SETTLE_MS)).toBe(1);
    expect(await titleReadySessions(env, received + SESSION_END_SETTLE_MS + 1)).toBe(0);
    expect(e.sqlite.query(`SELECT status, task, held_by FROM agent_runs`).all()).toEqual([{ status: 'queued', task: 'title-summary', held_by: 'worker' }]);
  });

  it('holds an end\'s title while the transcript bytes its end hook sends after the end are still arriving or unread', async () => {
    const e = sqliteEnv();
    const t = await issueMemberToken(e.db, { memberId: 'mem_machine_1', machineId: 'machine_1' }, Date.now());
    const post = async (over: Record<string, unknown>) => (await worker.fetch(memberPost(t.token, envelope(over)), e.env, e.deferred)).json() as Promise<Record<string, unknown>>;
    const env = { ...serverEnvFromBindings(e.env), origin: 'https://s' };
    const receivedAt = (): number => (e.sqlite.query(`SELECT last_received_at AS at FROM sessions WHERE session_id = 'sess_1'`).get() as { at: number }).at;

    await post({ eventId: uuid(1), kind: 'prompt', payload: { promptId: uuid(20), text: 'first turn', origin: 'user' } });
    e.sqlite.run(`INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, size, parsed_offset, first_received_at, last_received_at, token_id)
      VALUES ('proj_1', 'tx', 'sess_1', 'machine_1', 100, 100, 1, 2, ?)`, [t.tokenId]);
    // The end lands with every byte received so far read: the material reads as ready at this instant.
    await post({ eventId: uuid(2), kind: 'session.end', payload: { endedAt: 5_000 } });
    await e.deferred.settle();
    expect(e.sqlite.query(`SELECT count(*) AS n FROM agent_runs`).get()).toEqual({ n: 0 });
    const end = receivedAt();
    // The end hook then sends the transcript's tail, a moment after the end.
    const tail = end + 1_000;
    e.sqlite.run(`UPDATE sessions SET last_received_at = ? WHERE session_id = 'sess_1'`, [tail]);
    e.sqlite.run(`UPDATE transcripts SET size = 200, last_received_at = ? WHERE transcript_id = 'tx'`, [tail]);
    expect(await titleReadySessions(env, end + SESSION_END_SETTLE_MS)).toBe(0);
    // Settled but unpublished: still held.
    expect(await titleReadySessions(env, tail + SESSION_END_SETTLE_MS)).toBe(0);
    e.sqlite.run('UPDATE transcripts SET parsed_offset=size');
    await publishFixture(e);
    expect(await titleReadySessions(env, tail + SESSION_END_SETTLE_MS)).toBe(1);
  });
});
