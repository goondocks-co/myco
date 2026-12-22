import type { RelationalStore } from '@myco-server-worker/core/adapters.js';

export async function seedRewriteEvents(db: RelationalStore, start: number, count: number, received: number, payload = '{}') {
  await db.prepare(`WITH RECURSIVE ids(i) AS (SELECT ?1 UNION ALL SELECT i+1 FROM ids WHERE i<?2)
    INSERT INTO events(rowid,project_id,event_id,session_id,token_id,kind,channel,payload,envelope_hash,created_at,received_at,payload_bytes)
    SELECT i,'proj_1','fixture-'||i,'bulk','token','notification','cli',?4,printf('%064d',i),1,?3,length(?4) FROM ids`)
    .bind(start, start + count - 1, received, payload).run();
}
