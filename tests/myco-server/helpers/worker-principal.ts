import type { WorkerPrincipal } from '@myco-server-worker/core/worker-lease.js';
import type { RelationalStore } from '@myco-server-worker/core/adapters.js';
import { sha256Hex } from '@myco-server-worker/hash.js';
import { toBase64Url } from '@myco-server-worker/base64.js';
import { runnerContactWrite, type ContactOutcome, type ReportedHarness } from '@myco-server-worker/core/worker-contacts.js';
import { commit } from '@myco-server-worker/db/index.js';

export const runnerWorker = (credentialId: string, machineId: string): WorkerPrincipal => ({
  kind: 'runner', credentialId, runnerId: `rn_${credentialId.slice(3)}`, machineId,
});

/** An already approved runner for tests of work after registration. */
export async function runnerCredential(db: RelationalStore, machineId: string, now: number) {
  const credentialId = `rc_${crypto.randomUUID()}`;
  const principal = runnerWorker(credentialId, machineId);
  const token = `mycorun_${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const expiresAt = Math.max(now, Date.now()) + 7 * 24 * 60 * 60 * 1000;
  await db.batch([
    db.prepare('INSERT INTO runners(id,name,machine_id,created_at) VALUES(?,?,?,?)')
      .bind(principal.runnerId, machineId, machineId, now),
    db.prepare('INSERT INTO runner_credentials(id,runner_id,token_hash,epoch,issued_at,expires_at,lineage_root) VALUES(?,?,?,1,?,?,?)')
      .bind(credentialId, principal.runnerId, await sha256Hex(token), now, expiresAt, credentialId),
  ]);
  return { token, tokenId: credentialId, principal };
}

export async function reportRunnerContact(db: RelationalStore, report: {
  credentialId: string; machineId: string; offers?: readonly ReportedHarness[];
  capabilities?: readonly string[]; reason?: ContactOutcome; now: number;
}) {
  await commit(db, runnerContactWrite(db, { runnerId: runnerWorker(report.credentialId, report.machineId).runnerId, ...report }));
}
