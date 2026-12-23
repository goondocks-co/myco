import { runStatus } from '@goondocks/myco-shared/vocabulary';
import { LEARNING_RETRY_KEY } from '../run-context.js';
import { write, type Bound } from '../index.js';
import { queueEnteredSql } from './queue-stay.js';
import { prepareBound } from '../kernel/statement.js';
import type { RelationalStore } from '../../core/adapters.js';

export const prepareClaimCompanion = (db: RelationalStore, bound: Bound) => prepareBound(db, bound);
/** A root is stored with what it is issued as; a successor with what the row it replaces holds, whatever the request believed that was. */
const issuedAs = (column: string, root: string) => `CASE WHEN ?7 IS NULL THEN ${root} ELSE (SELECT ${column} FROM member_credentials WHERE id=?7) END`;
/** The slots are its own fifteen: a condition appended to it binds after them. */
export const CREDENTIAL_INSERT_SQL = `INSERT INTO member_credentials (id, member_id, machine_id, token_hash, issued_at, expires_at, revoked_at, bytes_written, predecessor_id, lineage_root, lineage_started_at, first_used_at, runtime_label, runtime_kind, rotates,
                purpose, bound_project_id, source_enrollment_id, binding_ended_at)
              SELECT ?1, ?2, ?3, ?4, ?5, ?6, NULL, 0, ?7, ?8, ?9, NULL, ?10, ?11, ?12,
                ${issuedAs('purpose', '?13')}, ${issuedAs('bound_project_id', '?14')}, ${issuedAs('source_enrollment_id', '?15')}, ${issuedAs('binding_ended_at', 'NULL')}
               WHERE (?7 IS NULL OR EXISTS (SELECT 1 FROM member_credentials WHERE id=?7 AND revoked_at IS NULL AND rotates=1))`;
export const credentialInsert = write<readonly unknown[]>({name:'claim.credentialInsert',sql:CREDENTIAL_INSERT_SQL+' RETURNING id'});
/** Record the agent and runner versions reported when the runner claimed the attempt. */
export const pricedAttemptInsert = write<readonly unknown[]>({name:'claim.pricedAttemptRunner',sql:`INSERT INTO agent_run_attempts(project_id,run_id,attempt_id,leased_by,machine_id,claimed_at,owner_kind,runner_id,estimate_usd,profile_json,agent_version,runner_version,waited_for,waited_since,runner_payer,runner_fallback_reason,entry_id,login_id,login_kind,login_name,login_pays)
    SELECT project_id,id,dispatched_by,?,?,?,'runner',?,?,?,?,(SELECT c.version FROM runner_contacts c WHERE c.runner_id=agent_runs.leased_runner_id),waited_for,${queueEnteredSql('agent_runs')},runner_payer,runner_fallback_reason,entry_id,login_id,login_kind,login_name,login_pays FROM agent_runs
    WHERE project_id=? AND id=? AND status='${runStatus.key.running}' AND dispatched_by=?
    AND leased_runner_id=? AND leased_runner_credential_id=?
    ON CONFLICT(project_id,run_id,attempt_id) DO NOTHING`});
export const learningRetryWrite = write<readonly unknown[]>({name:'claim.learningRetryWrite',sql:`UPDATE agent_runs SET run_context = json_set(run_context, '$.${LEARNING_RETRY_KEY}',
      json((SELECT json_object('attemptId', ?, 'failures', failures, 'eligibleAt', eligible_at,
        'cardFailures', card_failures, 'cardRetryAt', card_retry_at, 'revision', revision,
        'turns', json((SELECT json_group_array(json_object('turnKey', turn_key, 'changes', changes, 'dueAt', due_at))
          FROM turn_cards c WHERE c.project_id = l.project_id AND c.session_id = l.session_id AND c.state = 'pending'
            AND c.turn_key IN (SELECT json_extract(value, '$.turnKey') FROM json_each(agent_runs.run_context, '$.assignment.turns')))))
        FROM learning_sessions l WHERE l.project_id = ? AND l.session_id = ?)))
    WHERE project_id = ? AND id = ? AND dispatched_by = ? AND status = '${runStatus.key.running}'`});
export const learningBackoffWrite = write<readonly unknown[]>({name:'claim.learningBackoffWrite',sql:`UPDATE learning_sessions SET failures = failures + 1,
      eligible_at = ? + CASE WHEN failures = 0 THEN 0 WHEN failures = 1 THEN ? WHEN failures = 2 THEN ? ELSE ? END
    WHERE project_id = ? AND session_id = ? AND eligible_at IS NOT NULL
      AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.project_id = learning_sessions.project_id AND r.id = ? AND r.dispatched_by = ?)`});
export const cardBackoffWrite = write<readonly unknown[]>({name:'claim.cardBackoffWrite',sql:`UPDATE learning_sessions SET card_failures = card_failures + 1,
      card_retry_at = ? + CASE WHEN card_failures = 0 THEN ? WHEN card_failures = 1 THEN ? ELSE ? END
    WHERE project_id = ? AND session_id = ?
      AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.project_id = learning_sessions.project_id AND r.id = ? AND r.dispatched_by = ?)`});
export const cardDueWrite = write<readonly unknown[]>({name:'claim.cardDueWrite',sql:`UPDATE turn_cards SET due_at = ? WHERE project_id = ? AND session_id = ? AND state = 'pending'
      AND turn_key IN (SELECT value FROM json_each(?))
      AND EXISTS (SELECT 1 FROM agent_runs r WHERE r.project_id = turn_cards.project_id AND r.id = ? AND r.dispatched_by = ?)`});
export const curationClaimWrite = write<readonly unknown[]>({name:'claim.curationClaimWrite',sql:`UPDATE spore_curation_work SET first_started_at=CASE WHEN failures=0 THEN ? ELSE first_started_at END,failures=failures+1,searches=0,write_refusal=NULL,read_bytes=?,
      due_at=? + CASE WHEN failures=0 THEN ? WHEN failures=1 THEN ? ELSE ? END,run_id=?
      WHERE project_id=? AND cluster_key=? AND EXISTS (SELECT 1 FROM agent_runs WHERE project_id=? AND id=? AND dispatched_by=?)`});
export const curationDirtyWrite = write<readonly unknown[]>({name:'claim.curationDirtyWrite',sql:`UPDATE spore_curation_changes SET dirty=1 WHERE project_id=? AND dirty=0
        AND EXISTS (SELECT 1 FROM spore_curation_work WHERE project_id=? AND cluster_key=? AND run_id=?)`});
