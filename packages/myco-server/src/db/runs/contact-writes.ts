import { write } from '../index.js';
import { renewingLeaseAuthority } from '../runners/lease-authority.js';

const contactAuthorities = [null,
  {worker:{kind:'runner',runnerId:'',credentialId:''},attempt:undefined}, {worker:{kind:'runner',runnerId:'',credentialId:''},attempt:''},
] as const;
export const contactAuthorityIndex = (attempt: string | undefined) => 1 + Number(attempt !== undefined);
export const runnerContactUpsert = contactAuthorities.map((authority,i) => write<readonly unknown[]>({name:`claim.runnerContactUpsert${['Open','Runner','RunnerAttempt'][i]}`,sql:`INSERT INTO runner_contacts (runner_id, machine_id, os, version, offers, capabilities, last_reason, last_seen_at, updated_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE 1${authority === null ? '' : ` AND EXISTS(SELECT 1 FROM agent_runs WHERE project_id=? AND id=? AND ${renewingLeaseAuthority(authority.worker,0,authority.attempt).sql})`}
     ON CONFLICT (runner_id) DO UPDATE SET
       machine_id = COALESCE(excluded.machine_id, runner_contacts.machine_id),
       os = COALESCE(excluded.os, runner_contacts.os),
       version = COALESCE(excluded.version, runner_contacts.version),
       offers = CASE WHEN ? = 1 THEN excluded.offers ELSE runner_contacts.offers END,
       capabilities = CASE WHEN ? = 1 THEN excluded.capabilities ELSE runner_contacts.capabilities END,
       last_reason = COALESCE(excluded.last_reason, runner_contacts.last_reason),
       last_seen_at = MAX(runner_contacts.last_seen_at, excluded.last_seen_at),
       updated_at = CASE WHEN ? = 1 THEN MAX(excluded.updated_at, runner_contacts.updated_at + 1) ELSE runner_contacts.updated_at END
     WHERE excluded.last_seen_at - runner_contacts.last_seen_at >= ?
       OR (? = 1 AND excluded.offers IS NOT runner_contacts.offers)
       OR (? = 1 AND excluded.capabilities IS NOT runner_contacts.capabilities)
       OR (excluded.last_reason IS NOT NULL AND excluded.last_reason IS NOT runner_contacts.last_reason)
       OR (excluded.machine_id IS NOT NULL AND excluded.machine_id IS NOT runner_contacts.machine_id)
       OR (excluded.version IS NOT NULL AND excluded.version IS NOT runner_contacts.version)`}));
