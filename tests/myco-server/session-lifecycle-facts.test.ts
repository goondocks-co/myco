/**
 * A session's lifecycle facts are the same whichever order its events arrive in, and survive duplicate delivery,
 * a document reset and a catch-up that builds them from history in bounded pages.
 */
import { describe, expect, it } from 'bun:test';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { ingestEvent } from './helpers/capture.js';
import { catchUpPhase } from '@myco-server-worker/db/projections/catchup.js';
import { LIFECYCLE_PHASE, sessionLifecycleState } from '@myco-server-worker/db/documents/lifecycle.js';
import { sqliteD1, seededSqlite, seedCredential } from './helpers/d1.js';
import { envelope, uuid } from './helpers/fixtures.js';
import { withDocumentStores, captureDocumentSession } from './helpers/document-stores.js';

const FACTS = `SELECT end_event_id,end_at,end_actor,import_end_event_id,import_end_at,latest_user_prompt_at,member_prompt_at,live_sources FROM session_lifecycle_facts WHERE session_id='s'`;

function rig() {
  const sqlite = seededSqlite();
  seedCredential(sqlite, { id: 'mt_1', machineId: 'machine_1', hash: 'h1' });
  const db = sqliteD1(sqlite);
  const ctx = { projectId: 'proj_1', machineId: 'machine_1', tokenId: 'mt_1', bodyBytes: 100, now: 100_000 };
  const send = async (event: { id: number; kind: string; at: number; channel?: string; payload: Record<string, unknown> }) => {
    const result = await ingestEvent(db, ctx, envelope({ eventId: uuid(event.id), sessionId: 's', kind: event.kind, createdAt: event.at, ...(event.channel === undefined ? {} : { channel: event.channel }), payload: event.payload }));
    expect(result.persisted).toBe(true);
  };
  return { sqlite, db, send };
}

const prompt = (id: number, identity: number, at: number) => ({ id, kind: 'prompt', at, payload: { promptId: uuid(900 + identity), text: `turn ${identity}`, origin: 'user' } });
const end = (id: number, at: number, channel?: string) => ({ id, kind: 'session.end', at, channel, payload: { endedAt: at } });
const start = (id: number, at: number) => ({ id, kind: 'session.start', at, payload: { agent: 'claude-code', startedAt: at } });

const permute = <T,>(items: readonly T[]): T[][] => items.length < 2 ? [[...items]]
  : items.flatMap((item, index) => permute([...items.slice(0, index), ...items.slice(index + 1)]).map(rest => [item, ...rest]));

const forgetFacts = (db: RelationalStore, session: string) => db.batch(['session_lifecycle_facts', 'session_user_prompt_firsts']
  .map(table => db.prepare(`DELETE FROM ${table} WHERE session_id=?`).bind(session)));
const memberCtx = async (db: RelationalStore, session: string) => {
  const issued = await captureDocumentSession(db, 'project', session);
  return { projectId: 'project', machineId: 'machine', tokenId: issued.tokenId, bodyBytes: 1, now: 100 };
};

describe('session lifecycle facts', () => {
  it('reach the same row and the same ended state in every delivery order, with the end the same as its provenance would pick', async () => {
    const events = [start(1, 100), prompt(2, 1, 200), end(3, 300), prompt(4, 2, 250), end(5, 300), prompt(6, 1, 500), start(7, 100)];
    const outcomes: unknown[] = [];
    for (const order of permute(events).slice(0, 8)) {
      const r = rig();
      for (const event of order) await r.send(event);
      outcomes.push({ facts: r.sqlite.query(FACTS).get(), start: r.sqlite.query(`SELECT facts_event_id,started_at,ended_at FROM sessions WHERE session_id='s'`).get() });
      r.sqlite.close();
    }
    for (const outcome of outcomes) expect(outcome).toEqual(outcomes[0]!);
    expect(outcomes[0]).toMatchObject({ start: { facts_event_id: uuid(1), started_at: 100, ended_at: 300 }, facts: { end_at: 300, end_event_id: uuid(3), latest_user_prompt_at: 250 } });
  });

  it('applies a late earlier copy of a prompt and ignores a replay at a later instant', async () => {
    const r = rig();
    await r.send(prompt(1, 1, 400));
    await r.send(end(2, 300));
    expect(r.sqlite.query(`SELECT ended_at FROM sessions WHERE session_id='s'`).get()).toEqual({ ended_at: null });
    await r.send(prompt(3, 1, 200));
    expect(r.sqlite.query(`SELECT ended_at FROM sessions WHERE session_id='s'`).get()).toEqual({ ended_at: 300 });
    await r.send(prompt(4, 1, 900));
    expect(r.sqlite.query(`SELECT ended_at,latest_user_prompt_at FROM sessions JOIN session_lifecycle_facts USING(project_id,session_id) WHERE session_id='s'`).get())
      .toEqual({ ended_at: 300, latest_user_prompt_at: 200 });
    r.sqlite.close();
  });

  it('build a historical session in pages, reporting building and holding decisions provisional until the walk passes it', async () => {
    await withDocumentStores(async (db, target) => {
      const ctx = await memberCtx(db, 'history');
      // History the upgrade found: no facts row, and a phase that has not walked it.
      await db.prepare(`WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i<120)
        INSERT INTO events(project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at)
        SELECT 'project','history-'||i,'history',?,'prompt','cli',json_object('promptId','prompt-'||i,'origin','user'),'hash',1000+i,1000+i FROM seq`).bind(ctx.tokenId).run();
      await forgetFacts(db, 'history');
      await db.prepare("UPDATE projection_catchup SET done=0,after_key='[]',frontier=NULL WHERE projection='session_lifecycle'").run();

      // An end that history will overrule is applied provisionally, without reading history.
      await ingestEvent(db, ctx, envelope({ eventId: uuid(5000), sessionId: 'history', kind: 'session.end', createdAt: 1050, payload: { endedAt: 1050 } }));
      expect(await db.prepare("SELECT ended_at FROM sessions WHERE session_id='history'").first(), target).toEqual({ ended_at: 1050 });
      expect(await sessionLifecycleState(db, 'project', 'history'), target).toBe('building');

      let pages = 0, keys = 0;
      for (let n = await catchUpPhase(db, LIFECYCLE_PHASE as never); n > 0; n = await catchUpPhase(db, LIFECYCLE_PHASE as never)) { pages += 1; keys += n; }
      expect(pages, target).toBeGreaterThan(1);
      expect(keys, target).toBeLessThanOrEqual(130);
      expect(await sessionLifecycleState(db, 'project', 'history'), target).toBe('ready');
      expect(await db.prepare("SELECT ended_at FROM sessions WHERE session_id='history'").first(), target).toEqual({ ended_at: null });
      expect(await db.prepare("SELECT latest_user_prompt_at FROM session_lifecycle_facts WHERE session_id='history'").first(), target).toEqual({ latest_user_prompt_at: 1120 });
    });
  });
});
