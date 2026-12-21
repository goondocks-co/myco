import { reaching, type SchemaStep } from './schema-step.js';
import { NEXT_SERVER_UPDATES } from './schema-vNEXT-server-updates.js';

export const SERVER_UPDATES_STEP: SchemaStep = {
  version: NEXT_SERVER_UPDATES,
  reaches: reaching(['deployment_settings', 'setting_revisions'], 'The operator reads the update policy and its revision in the write that requests a release.'),
  deploymentIndexes: [{ index: 'server_update_open', read: 'At most one pending or accepted request across this Deployment.' },
    { index: 'server_update_release', read: 'The last request for a release controls automatic retries.' }],
  statements: [
    `CREATE VIEW IF NOT EXISTS server_update_policy AS SELECT
      EXISTS (SELECT 1 FROM deployment_settings WHERE leaf='server.update.automatic' AND value='true') AS automatic,
      COALESCE((SELECT revision FROM setting_revisions WHERE scope='' AND leaf='server.update.automatic'),0) AS revision,
      (SELECT json_extract(value,'$') FROM deployment_settings WHERE leaf='server.update.channel') AS channel`,
    `CREATE TABLE IF NOT EXISTS server_operator (
      id INTEGER PRIMARY KEY CHECK(id=1), machine_id TEXT NOT NULL, member_id TEXT NOT NULL,
      bound_at INTEGER NOT NULL, fingerprint TEXT NOT NULL CHECK(length(fingerprint)>0),
      serving_version TEXT NOT NULL CHECK(length(serving_version)>0), serving_release TEXT NOT NULL,
      newest_release TEXT, last_seen_at INTEGER
    )`,
    `CREATE TABLE IF NOT EXISTS server_operator_changes (
      id INTEGER PRIMARY KEY, previous_machine TEXT NOT NULL, machine_id TEXT NOT NULL,
      previous_member TEXT NOT NULL, member_id TEXT NOT NULL, bound_at INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS server_update_requests (
      id TEXT PRIMARY KEY NOT NULL, protocol INTEGER NOT NULL, release TEXT NOT NULL,
      channel TEXT NOT NULL CHECK(channel IN ('stable','beta','alpha')),
      requested_at INTEGER NOT NULL, requested_by TEXT, policy_revision INTEGER,
      state TEXT NOT NULL CHECK(state IN ('pending','accepted','cancelled','settled')),
      attempt TEXT UNIQUE CHECK(length(trim(attempt))>0), predecessor TEXT, accepted_at INTEGER, cancelled_at INTEGER, cancelled_by TEXT,
      result TEXT CHECK(result IN ('updated','no_update','refused','failed','recovery_needed','abandoned')),
      reason TEXT CHECK(length(trim(reason))>0 AND length(reason)<=300),
      next_step TEXT CHECK(length(trim(next_step))>0 AND length(next_step)<=300), reported_at INTEGER, successor TEXT,
      CHECK(result NOT IN ('refused','failed','recovery_needed','abandoned') OR (reason IS NOT NULL AND next_step IS NOT NULL)),
      CHECK((requested_by IS NULL) <> (policy_revision IS NULL)),
      CHECK((state IN ('accepted','settled')) = (attempt IS NOT NULL AND predecessor IS NOT NULL)),
      CHECK(state NOT IN ('accepted','settled') OR accepted_at IS NOT NULL OR (state='settled' AND result='refused')),
      CHECK(state<>'settled' OR result IS NOT NULL)
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS server_update_open ON server_update_requests((1)) WHERE state='pending' OR state='accepted'`,
    `CREATE INDEX IF NOT EXISTS server_update_release ON server_update_requests(release)`,
    `CREATE TRIGGER IF NOT EXISTS server_operator_rebound AFTER UPDATE OF machine_id,member_id,fingerprint ON server_operator
      WHEN OLD.machine_id<>NEW.machine_id OR OLD.member_id<>NEW.member_id OR OLD.fingerprint<>NEW.fingerprint BEGIN
        INSERT INTO server_operator_changes(previous_machine,machine_id,previous_member,member_id,bound_at)
          VALUES(OLD.machine_id,NEW.machine_id,OLD.member_id,NEW.member_id,NEW.bound_at);
        UPDATE server_update_requests SET state='cancelled',cancelled_at=NEW.bound_at,cancelled_by=NEW.member_id WHERE state='pending';
        UPDATE server_operator SET newest_release=NULL,last_seen_at=NULL WHERE id=NEW.id;
      END`,
    `CREATE TRIGGER IF NOT EXISTS server_update_serving AFTER UPDATE ON server_update_requests
      WHEN NEW.state='settled' AND NEW.result='updated' BEGIN
        UPDATE server_operator SET serving_version=NEW.successor,serving_release=NEW.release WHERE serving_version=NEW.predecessor;
      END`,
  ],
};
