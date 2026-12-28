import { describe, expect, it } from 'bun:test';
import { commit } from '@myco-server-worker/db/index.js';
import { readWorkerFleet, runnerContactWrite, WORKER_CONTACT_RETENTION_MS } from '@myco-server-worker/core/worker-contacts.js';
import { seededSqlite, sqliteD1 } from './helpers/d1.js';

const NOW = 1_800_000_000_000;
const OFFER = [{ id: 'claude-code', authenticated: true }];

function runner(sqlite: ReturnType<typeof seededSqlite>, id: string) {
  sqlite.query(`INSERT INTO runners(id,name,created_at,created_by_member,registration_id) VALUES (?,?,?,?,?)`)
    .run(id, id, NOW - 1, 'mem_machine_1', `request_${id}`);
  sqlite.query(`INSERT INTO runner_credentials(id,runner_id,token_hash,epoch,issued_at,expires_at,lineage_root)
    VALUES (?,?,?,1,?,?,?)`).run(`rc_${id}`, id, `hash_${id}`, NOW - 1, NOW + WORKER_CONTACT_RETENTION_MS * 2, `rc_${id}`);
}

describe('fleet corrections', () => {
  it('retains contact history across pruning and replacement until a new machine reports', async () => {
    const sqlite = seededSqlite();
    try {
      const db = sqliteD1(sqlite);
      runner(sqlite, 'rn_history');
      const old = NOW - WORKER_CONTACT_RETENTION_MS - 1;
      await commit(db, runnerContactWrite(db, { runnerId: 'rn_history', offers: OFFER, now: old }));
      sqlite.query(`DELETE FROM runner_contacts WHERE runner_id = 'rn_history'`).run();
      expect((await readWorkerFleet(db, { kind: 'unrestricted' }, NOW))[0]?.runnerDetails).toMatchObject({ display: 'Offline', lastSeenAt: old, awaitingReplacement: false });
      sqlite.query(`UPDATE runners SET registration_id = 'replacement_request' WHERE id = 'rn_history'`).run();
      expect((await readWorkerFleet(db, { kind: 'unrestricted' }, NOW))[0]?.runnerDetails).toMatchObject({ display: 'Offline', lastSeenAt: old, awaitingReplacement: true });
      await commit(db, runnerContactWrite(db, { runnerId: 'rn_history', offers: OFFER, now: NOW }));
      expect((await readWorkerFleet(db, { kind: 'unrestricted' }, NOW))[0]?.runnerDetails).toMatchObject({ display: 'Online', lastSeenAt: NOW, awaitingReplacement: false });
    } finally { sqlite.close(); }
  });
});
