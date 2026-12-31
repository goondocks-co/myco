/** `POST /api/transcripts/reread`: an owner reads stored transcripts again after a parser fix (#1461). */
import { describe, expect, it } from 'bun:test';
import worker from '@myco-server-worker/index.js';
import { runTick, tickPacer } from '@myco-server-worker/core/tick.js';
import { requestReread, rereadJob } from '@myco-server-worker/db/documents/reread.js';
import { sqliteEnv } from './helpers/fixtures.js';
import { OWNER_ENV, asOwner, asOwnerPost } from './helpers/owner.js';
import { drainRereads } from './helpers/reread.js';

function seed(e: ReturnType<typeof sqliteEnv>): void {
  e.sqlite.run(`INSERT INTO sessions (project_id, session_id, machine_id, created_by_token_id, first_received_at, last_received_at) VALUES ('proj_1','s1','machine_1','mt_x',0,0)`);
  e.sqlite.run(`INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, agent, size, segment_count, first_received_at, last_received_at, token_id, parsed_offset, prompt_identity_scheme)
                VALUES ('proj_1','tx_0123456789abcdef0123456789abcdef','s1','machine_1','cursor',100,1,0,0,'mt_x',100,'offset-v1')`);
  e.sqlite.run("INSERT INTO transcript_publication(project_id,transcript_id,generation,session_id,published_offset,record_scheme,parser_version,updated_at) VALUES('proj_1','tx_0123456789abcdef0123456789abcdef',1,'s1',100,'source-record-v1',1,1)");
  // Retention pruned the first 40 bytes; the segment after them is still held.
  e.sqlite.run(`INSERT INTO transcript_segments (project_id, transcript_id, base_offset, length, blob_key, event_id, created_at, received_at, token_id)
                VALUES ('proj_1','tx_0123456789abcdef0123456789abcdef',40,60,?,'e40',0,0,'mt_x')`, ['a'.repeat(64)]);
}

const post = async (e: ReturnType<typeof sqliteEnv>, body: unknown) => {
  const res = await worker.fetch(await asOwnerPost(e.db, '/api/transcripts/reread', body), { ...e.env, ...OWNER_ENV });
  return { status: res.status, body: await res.json() as Record<string, unknown> };
};
type AcceptedJob = { job: { id: string; state: string; walked: number; rewound: number } };
const offset = (e: ReturnType<typeof sqliteEnv>) => e.sqlite.query('SELECT published_offset AS parsed_offset FROM transcript_publication').get();

describe('POST /api/transcripts/reread', () => {
  it('accepts a job, leaves the parse alone until the job runs, and rewinds every transcript an agent\'s parser reads', async () => {
    const e = sqliteEnv();
    seed(e);
    const accepted = await post(e, { agent: 'cursor' });
    expect(accepted.status).toBe(202);
    const job = (accepted.body as AcceptedJob).job;
    expect(job).toMatchObject({ state: 'running', walked: 0, rewound: 0 });
    expect(offset(e)).toEqual({ parsed_offset: 100 });
    await drainRereads(e.db);
    expect(offset(e)).toEqual({ parsed_offset: 40 });
    const progress = await worker.fetch(await asOwner(e.db, `/api/transcripts/reread/${job.id}`), { ...e.env, ...OWNER_ENV });
    expect(progress.status).toBe(200);
    expect(await progress.json()).toMatchObject({ job: { id: job.id, state: 'complete', walked: 1, rewound: 1 } });
  });

  it('accepts one session\'s reread and rewinds only that session', async () => {
    const e = sqliteEnv();
    seed(e);
    const accepted = await post(e, { projectId: 'proj_1', sessionId: 'another' });
    expect(accepted.status).toBe(202);
    await drainRereads(e.db);
    expect(offset(e)).toEqual({ parsed_offset: 100 });
    await post(e, { projectId: 'proj_1', sessionId: 's1' });
    await drainRereads(e.db);
    expect(offset(e)).toEqual({ parsed_offset: 40 });
  });

  it('finishes on a server nobody uses, page after page', async () => {
    const e = sqliteEnv();
    seed(e);
    e.sqlite.run(`INSERT INTO transcripts (project_id, transcript_id, session_id, machine_id, agent, size, segment_count, first_received_at, last_received_at, token_id)
      SELECT 'proj_1',printf('tx_%032d',key),'s1','machine_1','codex',0,0,0,0,'mt_x' FROM json_each(?)`, [JSON.stringify(Array(600).fill(0))]);
    const pacer = tickPacer();
    let now = 4_000_000_000_000;
    const wake = async (workRequested = false) => {
      const { state, nextWakeMs } = await runTick(e.serverEnv, now, { wake: 'clock', pacer, workRequested });
      now += nextWakeMs ?? 15 * 60_000;
      return state;
    };
    await wake();
    expect(await wake()).toBe('deep_sleep');
    const { id } = await requestReread(e.serverEnv.db, { agent: 'cursor' }, 'mem_1', now);
    for (let i = 0; i < 3; i++) await wake(i === 0);
    expect(await rereadJob(e.serverEnv.db, id)).toMatchObject({ state: 'complete', walked: 601, rewound: 1 });
  });

  it('is refused without an owner session', async () => {
    const e = sqliteEnv();
    const res = await worker.fetch(new Request('https://s/api/transcripts/reread', { method: 'POST', headers: { 'cf-connecting-ip': '1.2.3.4', origin: 'https://s' }, body: '{"agent":"cursor"}' }), { ...e.env, ...OWNER_ENV });
    expect(res.status).toBe(401);
  });
});
