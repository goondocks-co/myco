import { bindOperatorSql, personRequest, renderOperatorSql } from '@goondocks/myco-shared/server-update';
import type { Database } from 'bun:sqlite';
import type { SeededDeployment } from './index.ts';

/** In-flight state captured between its admission and settlement. Add it only to the private snapshot. */
export function seedRecoveryEdges(copy: Database, project: string, seed: SeededDeployment, now: number): void {
  const expires = now + 60_000;
  const runner = seed.runs.runner.id;
  const binding = { memberId: 'owner', fingerprint: 'binding', servingVersion: 'v1', servingRelease: '2.0.0' };
  const bind = (machineId: string, prior?: string) => copy.query<{ generation: string }, []>(renderOperatorSql(
    bindOperatorSql({ ...binding, machineId }, now, prior ? { ...binding, generation: prior } : null))).get()!.generation;
  const generation = bind('current', bind('previous'));
  copy.exec(renderOperatorSql(personRequest({ ...binding, generation, configuredChannel: null, newestRelease: null },
    { release: '2.0.1', channel: 'stable' }, 'pending', now, binding.memberId)));
  copy.run(`INSERT INTO device_requests(id,device_hash,user_hash,machine_id,machine_name,os,source_ip,created_at,expires_at,next_poll_at)
    VALUES ('recovery-device','device-hash','code-hash','recovery-machine','Recovering device','linux','192.0.2.1',?,?,?)`, [now, expires, now]);
  copy.run(`INSERT INTO identity_link_authorities(id,key_hash,member_id,created_at,expires_at)
    SELECT 'recovery-link','link-hash',id,?,? FROM members WHERE revoked_at IS NULL ORDER BY id LIMIT 1`, [now, expires]);
  copy.run(`INSERT INTO external_grants(id,project_id,key_hash,created_by,created_at,expires_at)
    SELECT 'recovery-grant',?,'grant-hash',id,?,? FROM members WHERE revoked_at IS NULL ORDER BY id LIMIT 1`, [project, now, expires]);
  copy.run("INSERT OR IGNORE INTO runner_observations(runner_id,availability,reason,observed_at) VALUES (?,'ready','ready',?)", [runner, now]);
  copy.run("INSERT INTO runner_update_requests(runner_id,id,requested_at) VALUES (?,'recovery-update',?)", [runner, now]);
  copy.run("INSERT INTO runner_update_reports(runner_id,channel,current_version) VALUES (?,'stable','2.0.0')", [runner]);
  copy.run("INSERT INTO login_health(login_id,runner_id,version,failure,since) VALUES ('lg_recovery',?,'1','provider_auth',?)", [runner, now]);
  copy.run("INSERT INTO entry_proofs(runner_id,login_id,agent,model,effort,version,agent_version,worked,at) VALUES (?,'lg_recovery','agent','','','1','1',1,?)", [runner, now]);
  copy.run(`INSERT INTO agent_tests(id,runner_id,agent,login_id,version,model,sign_in,state,created_at,created_by,ends_at)
    VALUES ('recovery-test',?,'agent','lg_recovery','1','',0,'waiting',?,'owner',?)`, [runner, now, expires]);
  copy.run("INSERT INTO job_failures(job,failures,first_failed_at,last_failed_at,reason) VALUES ('storage-day',2,?,?,'database_error')", [now, now]);
  copy.run("INSERT INTO store_size_days(day,measured_at,size_bytes) VALUES ('2026-01-01',?,1)", [now]);
  copy.run("INSERT INTO backup_publications(key,expires_at) VALUES ('backups/recovery-pending.json',?)", [expires]);
  copy.run('UPDATE deployment_ownership SET setup_completed_at=? WHERE id=1', [now]);
  copy.run("INSERT INTO object_settlement_intents(physical,kind,expires_at) VALUES ('backups/recovery-pending.json','backup',?)", [expires]);
  copy.run("INSERT INTO backup_release_candidates(id,created_at) VALUES (?,?)", [seed.runs.backup, now]);
  copy.run(`INSERT INTO blob_release_candidates(project_id,key,generation,created_at) SELECT project_id,key,generation,? FROM blobs WHERE project_id=? ORDER BY key LIMIT 1
    ON CONFLICT(project_id,key) DO UPDATE SET generation=excluded.generation`, [now, project]);
  copy.run(`INSERT INTO blob_reservations(reservation_id,project_id,key,token_id,size,expires_at)
    VALUES (?,?,?,?,1,?)`, [crypto.randomUUID(), project, 'a'.repeat(64), 'recovery-upload', expires]);
  // A piece an earlier server queued for archiving, which nothing writes now.
  copy.run(`INSERT INTO raw_archive_refs(project_id,source_kind,source_id,session_id,size,received_at,transcript_id,base_offset,length,source_blob_key,source_generation,token_id,eligible_at)
    SELECT t.project_id,'transcript',t.transcript_id||':0',t.session_id,b.size,?,t.transcript_id,0,b.size,b.key,b.generation,'recovery-upload',?
    FROM transcripts t JOIN blobs b ON b.project_id=t.project_id WHERE t.project_id=? ORDER BY t.transcript_id,b.key LIMIT 1`, [now, now, project]);
  copy.exec(`INSERT INTO recovery_holds(token,acquired_at) VALUES ('recovery-hold',${now}); INSERT OR IGNORE INTO storage_usage(project_id,blobs,registered_logical_bytes) VALUES ('',1,1)`);
  copy.run("UPDATE object_reconciliation_cursor SET physical='backups/recovery-pending.json' WHERE slot=1");
  copy.run(`INSERT INTO embedding_switches(slot,id,provider,model,model_key,from_model_key,estimated_tokens,estimated_sources,
    progressed_at,state,started_at,started_by,updated_at)
    SELECT 'deployment','recovery-switch','workers-ai','@cf/baai/bge-base-en-v1.5','next','previous',10,1,?,'building',?,id,?
    FROM members WHERE revoked_at IS NULL ORDER BY id LIMIT 1`, [now, now, now]);
}
