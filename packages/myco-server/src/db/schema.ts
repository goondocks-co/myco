import { DELEGATION_LABEL_STEP } from './schema-steps-delegation-label.js';
import { PROJECT_CHANGE_MARKS_STEP } from './schema-steps-project-change-marks.js';
import { ADMITTED_RETIREMENT_STEPS, RETIRE_TELEMETRY_INDEXES_STEP } from './schema-steps-admitted-retirements.js';
import { MEMBERSHIP_MARKS_STEP } from './schema-steps-membership-marks.js';
import { MEMBERSHIP_SWITCH_STEP } from './schema-steps-membership-switch.js';
import { RETIRED_RUNNER_HARNESSES_STEP } from './schema-steps-retired-runner-harnesses.js';
import { EVENT_PAGE_REWRITE_STEP } from './schema-steps-event-page-rewrite.js';
import { SERVER_UPDATES_STEP } from './schema-steps-server-updates.js';
import { TRANSCRIPT_PIECES_STEP } from './schema-steps-transcript-pieces.js';
import { EVENT_QUEUE_STEP } from './schema-steps-event-queue.js';
import { WAITING_FOLDERS_STEP } from './schema-steps-waiting-folders.js';
import { TELEMETRY_SCOPE_STEPS } from './schema-steps-telemetry-scope.js';
import { TELEMETRY_INTAKE_STEP } from './schema-steps-telemetry-intake.js';
import { RETIRE_TELEMETRY_REPORTS_STEP } from './schema-steps-retire-telemetry-reports.js';
import { OWNERSHIP_READS_STEPS } from './schema-steps-ownership-reads.js';
import { ADMITTED_AGGREGATES_STEPS } from './schema-steps-admitted-aggregates.js';
import { ADMITTED_PAGES_STEPS } from './schema-steps-admitted-pages.js';
import { BLOB_ENCODING_STEP } from './schema-steps-blob-encoding.js';
import { TOKEN_KINDS_STEP } from './schema-steps-token-kinds.js';
import { STORE_SIZE_DAYS_STEP } from './schema-steps-store-size-days.js';
import { DECISION_MODELS_STEP } from './schema-steps-decision-models.js';
import { ERASED_SPORES_STEP } from './schema-steps-erased-spores.js';
import { MEMBERSHIP_UPGRADE_STEP } from './schema-steps-membership-upgrade.js';
import { PROJECT_MEMBERSHIP_STEP } from './schema-steps-project-membership.js';
import { SEARCH_SECTIONS_STEP } from './schema-steps-search-sections.js';
import { SPEND_EXPIRY_STEP } from './schema-steps-spend-expiry.js';
import { RETIRE_WORKER_TABLES_STEP } from './schema-steps-retire-worker-tables.js';
import { RETIRE_WORKER_CONTACT_PHASE_STEP } from './schema-steps-retire-worker-contact-phase.js';
import { SESSION_DELETION_REACH_STEPS } from './schema-steps-session-deletion-reach.js';
import { PROJECT_REMOTE_NAMES_STEP } from './schema-steps-project-remote-names.js';
import { WORK_HISTORY_STEP } from './schema-steps-work-history.js';
import { EVENT_REFS_SESSION_INDEX_RETIREMENT_STEPS } from './schema-steps-event-refs-session-index-retirement.js';
import { SETTLED_SESSION_CONTENT_STEPS } from './schema-steps-settled-session-content.js';
import { TURN_ORDER_STEPS } from './schema-steps-turn-order.js';
import { INSTRUCTION_TURN_INDEX_STEP } from './schema-steps-instruction-turn-index.js';
import { SET_ASIDE_STEP } from './schema-steps-set-aside.js';
import { SETUP_COMPLETION_STEP } from './schema-steps-setup-completion.js';
import { MACHINE_LIVE_INDEX_RETIREMENT_STEPS } from './schema-steps-machine-live-index-retirement.js';
import { REPOSITORY_DISCONNECT_STEPS } from './schema-steps-repository-disconnects.js';
import { REMOTE_BINDER_STEPS } from './schema-steps-remote-binders.js';
import { SESSION_CONTENT_STEPS } from './schema-steps-session-content.js';
import { UNUSED_INDEX_RETIREMENT_STEPS } from './schema-steps-unused-index-retirement.js';
import { SESSION_PACK_STEPS } from './schema-steps-session-packs.js';
import { RELEASE_WORK_GENERATION_STEPS } from './schema-steps-release-work-generation.js';
import { RUNNER_PAYER_STEPS } from './schema-steps-runner-payer.js';
import { AGENTS_LIST_STEP } from './schema-steps-agents-list.js';
import { BACKGROUND_WORK_STEP } from './schema-steps-background-work.js';
import { READMISSION_STEP } from './schema-steps-readmission.js';
import { HELD_PEOPLE_STEP } from './schema-steps-held-people.js';
import { EARLIER_PLANS_STEP, PLAN_CONTRIBUTORS_STEP } from './schema-steps-plan-contributors.js';
import { REMOVED_PROJECTS_STEP } from './schema-steps-removed-projects.js';
import { INVITED_NAMES_STEP } from './schema-steps-invited-names.js';
import { INVITED_PROJECTS_STEP } from './schema-steps-invited-projects.js';
import { RETIRE_BACKUP_RETENTION_STEP } from './schema-steps-retire-backup-retention.js';
import { SEARCH_CHECK_STEP } from './schema-steps-search-check.js';
import { SIGNAL_DECISIONS_STEP } from './schema-steps-signal-decisions.js';
import { SESSION_EVIDENCE_STEP } from './schema-steps-session-evidence.js';
import { EVIDENCE_EXCHANGE_STEP } from './schema-steps-evidence-exchange.js';
import { PLUGINS_STEP } from './schema-steps-plugins.js';
import { TOOL_TURN_INDEX_STEP } from './schema-steps-tool-turn-index.js';
import { STARTED_WITH_WORK_STEP } from './schema-steps-started-with-work.js';
import { LEARN_AT_WORK_STEP } from './schema-steps-learn-at-work.js';
import { LEARNING_WAIT_STEP } from './schema-steps-learning-wait.js';
import { TITLE_HOLD_STEP } from './schema-steps-title-hold.js';
import { TOOL_TURNS_STEP } from './schema-steps-tool-turns.js';
import { DECISION_USES_STEP } from './schema-steps-decision-uses.js';
import { CAPTURE_FOLDERS_STEP } from './schema-steps-capture-folders.js';
import { RUNNER_MACHINE_STEPS } from './schema-steps-runner-machine.js';
import { RUNNER_SECRET_HEALTH_STEPS } from './schema-steps-runner-secret-health.js';
import { TELEMETRY_EXACT_STEPS } from './schema-steps-telemetry-exact.js';
import { NOTE_ORIGIN_STEPS } from './schema-steps-note-origin.js';
import { SESSION_ACTIVITY_STEPS } from './schema-steps-session-activity.js';
import { TELEMETRY_STEPS } from './schema-steps-telemetry.js';
import { RUN_INTERRUPTION_STEPS } from './schema-steps-run-interruptions.js';
import { CURATION_UNDO_STEPS } from './schema-steps-curation-undo.js';
import { REWIND_STEPS } from './schema-steps-rewind.js';
import { ATTENTION_STEPS } from './schema-steps-attention.js';
import { CURATION_ANSWER_STEPS } from './schema-steps-curation-answer.js';
import { PUBLICATION_MARK_STEPS } from './schema-steps-publication-mark.js';
import { GITHUB_APP_PROJECT_STEPS } from './schema-steps-github-app-projects.js';
import { TOOL_DELIVERY_STEPS } from './schema-steps-tool-delivery.js';
import { SESSION_CURRENT_STEPS } from './schema-steps-session-current.js';
import { TURN_LEAD_STEPS } from './schema-steps-turn-lead.js';
import { DIRECT_TITLE_STEPS } from './schema-steps-direct-titles.js';
import { MACHINE_UPDATE_STEPS } from './schema-steps-machine-updates.js';
import { TURN_COVERAGE_STEPS } from './schema-steps-turn-coverage.js';
import { contextDeliverySteps } from './schema-steps-context-delivery.js';
import { curationChangeSql } from './curation-changes.js';
import { changing, reaching, retiring } from './schema-step.js';
import { NEXT_CURATION_WHOLE_BASE } from './schema-vNEXT-curation-whole-base.js';
import { LEARNING_WINDOW_STEPS } from './schema-steps-learning-window.js';
import { V723, V723_STATEMENTS, V723_REACHES, V723_DEPLOYMENT_INDEXES } from './schema-v723.js';
import type { SchemaStep, DeploymentIndex } from './schema-step.js';
import { V727, V727_STATEMENTS, V727_REACHES, V727_DEPLOYMENT_INDEXES } from './schema-v727.js';
import { SESSION_LIFECYCLE_STEPS } from './schema-v728.js';
import { CARD_SETTLE_AND_LOCATOR_STEPS } from './schema-vNEXT-s2b2.js';
import { NEXT_S6, VNEXT_S6_INDEX_STEPS, VNEXT_S6_STATEMENTS, VNEXT_S6_REACHES, VNEXT_S6_DEPLOYMENT_INDEXES } from './schema-vNEXT-s6.js';
import { V718, V718_STATEMENTS, V718_REACHES, V718_DEPLOYMENT_INDEXES } from './schema-v718.js';
import { V720, V720_RETIRES, V720_STATEMENTS, V720_REACHES, V720_DEPLOYMENT_INDEXES } from './schema-v720.js';
import { V721, V721_STATEMENTS, V721_REACHES, V721_DEPLOYMENT_INDEXES } from './schema-v721.js';
import { V722, V722_RETIRES, V722_STATEMENTS, V722_REACHES } from './schema-v722.js';
import { V724, V724_STATEMENTS, V724_REACHES, V724_DEPLOYMENT_INDEXES } from './schema-v724.js';
import { V725, V725_STATEMENTS, V725_REACHES } from './schema-v725.js';
import { V726, V726_STATEMENTS, V726_REACHES } from './schema-v726.js';
import { V731, V731_INDEX_STEPS, V731_STATEMENTS, V731_REACHES, V731_DEPLOYMENT_INDEXES } from './schema-v731.js';
import { NEXT_S8A2, NEXT_S8A2_STATEMENTS } from './schema-vNEXT-s8a2.js';
import { VNEXT_S4B_STEPS } from './schema-vNEXT-s4b.js';
import { VNEXT_S2C_STEPS } from './schema-vNEXT-s2c.js';
import { VNEXT_S6B_STEPS } from './schema-vNEXT-s6b.js';
import { VNEXT_S2D_STEPS } from './schema-vNEXT-s2d.js';
import { VNEXT_S4B2_STEPS } from './schema-vNEXT-s4b2.js';
import { VNEXT_S1C_STEPS } from './schema-vNEXT-s1c.js';
import { VNEXT_S2C2_STEPS } from './schema-vNEXT-s2c2.js';
import { VNEXT_S2E_STEPS } from './schema-vNEXT-s2e.js';
import { V717, V717_RETIRES, V717_STATEMENTS, V717_REACHES } from './schema-v717.js';
import { VNEXT_S7_STEPS } from './schema-vNEXT-s7.js';
import { VNEXT_S8B_STEPS } from './schema-steps-backup-retention.js';
import { VNEXT_S5D_STEPS } from './schema-steps-release-provenance.js';
import { VNEXT_S4C_STEPS } from './schema-steps-session-served-items.js';
import { INGEST_RETIREMENT_STEPS } from './schema-steps-ingest-retirement.js';
import { VNEXT_SEARCH_STEPS } from './schema-steps-search-documents.js';
import { VNEXT_S8C_STEPS } from './schema-steps-restore-jobs.js';
import { VNEXT_S9A_STEPS } from './schema-steps-plans-activity.js';
import { SEARCH_RETIREMENT_STEPS } from './schema-steps-search-retirement.js';
import { PLAN_PAGE_STEPS } from './schema-steps-plan-pages.js';
import { VNEXT_PLAN_CURATION_STEPS } from './schema-steps-plan-curation.js';
import { RUN_HOURS_STEPS } from './schema-steps-run-hours.js';
import { PULLED_WAITING_STEPS } from './schema-steps-pulled-waiting.js';
import { RUN_LIVENESS_STEPS } from './schema-steps-run-liveness.js';
import { PUBLICATION_REOPEN_STEPS } from './schema-steps-publication-reopen.js';
import { RUN_DRIFT_STEPS } from './schema-steps-run-drift.js';
import { V719, V719_STATEMENTS, V719_REACHES, V719_DEPLOYMENT_INDEXES } from './schema-v719.js';
import { V710_STATEMENTS, V710_REACHES } from './schema-v710.js';
import { V711_STATEMENTS, V711_REACHES, V711_DEPLOYMENT_INDEXES } from './schema-v711.js';
import { V712_STATEMENTS, V712_REACHES, V712_DEPLOYMENT_INDEXES } from './schema-v712.js';
import { V713, V713_STATEMENTS, V713_REACHES, V713_DEPLOYMENT_INDEXES } from './schema-v713.js';
import { V714, V714_STATEMENTS, V714_REACHES, V714_DEPLOYMENT_INDEXES } from './schema-v714.js';
import { V715, V715_STATEMENTS, V715_REACHES } from './schema-v715.js';
import { V716, V716_STATEMENTS, V716_REACHES } from './schema-v716.js';
import { V709_RETIRES, V709_STATEMENTS, V709_REACHES } from './schema-v709.js';
import { V701_STATEMENTS, V701_REACHES } from './schema-v701.js';
import { V702_STATEMENTS, V702_REACHES, V702_DEPLOYMENT_INDEXES } from './schema-v702.js';
import { V703_STATEMENTS, V703_REACHES } from './schema-v703.js';
import { V704_STATEMENTS, V704_REACHES } from './schema-v704.js';
import { V705_STATEMENTS, V705_REACHES } from './schema-v705.js';
import { V706_STATEMENTS, V706_REACHES, V706_DEPLOYMENT_INDEXES } from './schema-v706.js';
import { V707_STATEMENTS, V707_REACHES, V707_DEPLOYMENT_INDEXES } from './schema-v707.js';
import { V708_STATEMENTS, V708_REACHES } from './schema-v708.js';
import { V699_STATEMENTS, V699_REACHES } from './schema-v699.js';
import { V700_STATEMENTS, V700_REACHES } from './schema-v700.js';
import { V698_STATEMENTS, V698_REACHES } from './schema-v698.js';
import { V697_STATEMENTS, V697_REACHES } from './schema-v697.js';
import { V696_STATEMENTS, V696_REACHES, V696_DEPLOYMENT_INDEXES } from './schema-v696.js';
import { V695_STATEMENTS, V695_REACHES } from './schema-v695.js';
import { V694_STATEMENTS, V694_REACHES } from './schema-v694.js';
import { V693_STATEMENTS, V693_REACHES, V693_DEPLOYMENT_INDEXES } from './schema-v693.js';
import { LEARNING_QUIET_MARGIN_STEPS } from './schema-v659.js';
import { LEARNING_QUIET_STEPS } from './schema-v619.js';
import { LEARNING_SOURCE_STEPS } from './schema-v546.js';
import { LEARNING_WORK_INDEX_STEPS } from './schema-v617.js';
import { READ_COST_STEPS } from './schema-v538.js';
import { V545_STATEMENTS, V545_REACHES } from './schema-v545.js';
import { V537_STATEMENTS, V537_DEPLOYMENT_INDEXES } from './schema-v537.js';
import { V536_STATEMENTS, V536_REACHES } from './schema-v536.js';
import { V535_STATEMENTS, V535_REACHES } from './schema-v535.js';
import { V465_STATEMENTS, V465_REACHES } from './schema-v465.js';
import { PUBLICATION_QUEUE_STEPS } from './schema-v501.js';
import { PUBLICATION_FACT_STEPS } from './schema-v467.js';
import { V466_STATEMENTS, V466_REACHES } from './schema-v466.js';
import { MAX_PAYLOAD_BYTES } from '../ingest/envelope.js';
import { rawCredentialOwner, rawCredentialProvenance, rawTranscriptOwner, rawTranscriptProvenance, rawTranscriptClaimMember } from './raw/provenance.js';
import { PROCESSED_FIELDS, processedReferenceSql } from './processed-resources.js';
import { blobObjectKeySql } from '../core/blob-objects.js';
import { TITLING_TASK } from '../core/task-catalogue.js';
import { MEMBER_TOKEN_TTL_MS } from '../constants.js';
import { V19_STATEMENTS, V19_DEPLOYMENT_INDEXES } from './schema-v19.js';
import { embeddingSourcesView, SOURCES_WITH_PRESENTED_SESSION_DATE, V20_STATEMENTS } from './schema-v20.js';
import { PROVEN_EMBEDDING_SOURCES } from './embedding-sources.js';
import { occurredAt } from './session-dates.js';
import { V21_STATEMENTS } from './schema-v21.js';
import { V22_STATEMENTS } from './schema-v22.js';
import { V49_STATEMENTS } from './schema-v49.js';
import { V50_STATEMENTS } from './schema-v50.js';
import { V51_STATEMENTS } from './schema-v51.js';
import { V52_STATEMENTS } from './schema-v52.js';
import { V53_STATEMENTS } from './schema-v53.js';
import { V54_STATEMENTS } from './schema-v54.js';
import { V55_STATEMENTS } from './schema-v55.js';
import { V56_STATEMENTS } from './schema-v56.js';
import { V57_STATEMENTS, V57_DEPLOYMENT_INDEXES } from './schema-v57.js';
import { V58_STATEMENTS } from './schema-v58.js';
import { V59_STATEMENTS, V59_DEPLOYMENT_INDEXES } from './schema-v59.js';
import { V60_STATEMENTS, V60_DEPLOYMENT_INDEXES } from './schema-v60.js';
import { V61_STATEMENTS } from './schema-v61.js';
import { V62_STATEMENTS } from './schema-v62.js';
import { V63_STATEMENTS } from './schema-v63.js';
import { V64_STATEMENTS } from './schema-v64.js';
import { V65_STATEMENTS, V65_DEPLOYMENT_INDEXES } from './schema-v65.js';
import { V66_STATEMENTS } from './schema-v66.js';
import { V67_STATEMENTS, V67_DEPLOYMENT_INDEXES } from './schema-v67.js';
import { V68_STATEMENTS } from './schema-v68.js';
import { V73_STATEMENTS } from './schema-v73.js';
import { V75_STATEMENTS, V75_DEPLOYMENT_INDEXES } from './schema-v75.js';
import { V76_STATEMENTS } from './schema-v76.js';
import { V77_STATEMENTS, V77_DEPLOYMENT_INDEXES } from './schema-v77.js';
import { V78_STATEMENTS } from './schema-v78.js';
import { V79_STATEMENTS, V79_DEPLOYMENT_INDEXES } from './schema-v79.js';
import { V81_STATEMENTS, V81_DEPLOYMENT_INDEXES } from './schema-v81.js';
import { V80_STATEMENTS } from './schema-v80.js';
import { V82_STATEMENTS, V82_DEPLOYMENT_INDEXES } from './schema-v82.js';
import { V83_STATEMENTS, V83_DEPLOYMENT_INDEXES } from './schema-v83.js';
import { V84_STATEMENTS } from './schema-v84.js';
import { V85_STATEMENTS } from './schema-v85.js';
import { V86_RETIRES, V86_STATEMENTS } from './schema-v86.js';
import { V88_STATEMENTS } from './schema-v88.js';
import { ASK_PROTOCOLS, PROMPT_SCOPE_REASONS } from '@goondocks/myco-shared/prompt-identity';
import { V87_STATEMENTS } from './schema-v87.js';
import { V90_STATEMENTS } from './schema-v90.js';
import { V91_STATEMENTS } from './schema-v91.js';
import { V92_STATEMENTS } from './schema-v92.js';
import { V93_STATEMENTS } from './schema-v93.js';
import { V94_STATEMENTS } from './schema-v94.js';
import { V95_STATEMENTS } from './schema-v95.js';
import { V96_STATEMENTS } from './schema-v96.js';
import { V97_STATEMENTS } from './schema-v97.js';
import { V98_STATEMENTS } from './schema-v98.js';
import { V99_STATEMENTS } from './schema-v99.js';
import { V100_STATEMENTS, V100_DEPLOYMENT_INDEXES } from './schema-v100.js';
import { V101_STATEMENTS, V101_REACHES } from './schema-v101.js';
import { V102_STATEMENTS, V102_REACHES } from './schema-v102.js';
import { V103_STATEMENTS, V103_REACHES } from './schema-v103.js';
import { V104_STATEMENTS } from './schema-v104.js';
import { V105_STATEMENTS, V105_REACHES, V105_DEPLOYMENT_INDEXES } from './schema-v105.js';
import { V106_STATEMENTS, V106_REACHES } from './schema-v106.js';
import { V107_STATEMENTS, V107_REACHES } from './schema-v107.js';
import { V108_STATEMENTS, V108_REACHES } from './schema-v108.js';
import { V109_STATEMENTS, V109_REACHES } from './schema-v109.js';
import { V110_STATEMENTS, V110_REACHES, V110_DEPLOYMENT_INDEXES } from './schema-v110.js';
import { V111_STATEMENTS, V111_REACHES, V111_DEPLOYMENT_INDEXES } from './schema-v111.js';
import { V112_STATEMENTS, V112_REACHES } from './schema-v112.js';
import { V113_STATEMENTS, V113_REACHES } from './schema-v113.js';
import { V114_STATEMENTS, V114_REACHES } from './schema-v114.js';
import { RETIREMENT_SCHEMA_STEPS } from './schema-v117.js';
import { UX_SCHEMA_STEPS } from './schema-v255.js';
import { DROP_CONTENT_SCHEMA_STEPS } from './schema-v265.js';
import { V115_RETIRES, V115_STATEMENTS, V115_REACHES } from './schema-v115.js';
import { V116_STATEMENTS, V116_REACHES } from './schema-v116.js';

import { projectIdGrammar, PROJECT_ID_GRAMMAR } from './project-id.js';

/** The lifetime byte ceiling steps 1 and 5 write into their credential tables' CHECK, verbatim, so their DDL renders byte for byte as applied. Step 48 drops it from `member_credentials`: capture is never refused for volume (#1416). */
const RETIRED_CREDENTIAL_BYTE_CEILING = 1_073_741_824;

/** Rows written by ingest under a project; every primary key and index leads with project_id. */
const V1_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS schema_meta (
     key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS projects (
     project_id TEXT PRIMARY KEY,
     name       TEXT NOT NULL,
     created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS member_tokens (
     id            TEXT PRIMARY KEY,
     project_id    TEXT NOT NULL REFERENCES projects(project_id),
     machine_id    TEXT,
     token_hash    TEXT NOT NULL,
     expires_at    INTEGER NOT NULL,
     revoked_at    INTEGER,
     bytes_written INTEGER NOT NULL DEFAULT 0,
     CONSTRAINT member_tokens_quota CHECK (bytes_written <= ${RETIRED_CREDENTIAL_BYTE_CEILING}))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_member_tokens_hash ON member_tokens (token_hash)`,
  `CREATE TABLE IF NOT EXISTS sessions (
     project_id          TEXT NOT NULL,
     session_id          TEXT NOT NULL,
     machine_id          TEXT,
     created_by_token_id TEXT NOT NULL,
     first_received_at   INTEGER NOT NULL,
     last_received_at    INTEGER NOT NULL,
     PRIMARY KEY (project_id, session_id))`,
  `CREATE TABLE IF NOT EXISTS events (
     project_id    TEXT NOT NULL,
     event_id      TEXT NOT NULL,
     session_id    TEXT NOT NULL,
     token_id      TEXT NOT NULL,
     kind          TEXT NOT NULL,
     channel       TEXT NOT NULL,
     payload       TEXT NOT NULL,
     envelope_hash TEXT NOT NULL,
     created_at    INTEGER NOT NULL,
     received_at   INTEGER NOT NULL,
     PRIMARY KEY (project_id, event_id))`,
  `CREATE INDEX IF NOT EXISTS idx_events_session ON events (project_id, session_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_events_token ON events (project_id, token_id, created_at)`,
];

/** Schema v2: a guard that aborts the step when a v1 project id is out of grammar, producer identity and spill key on events, session facts and the event that settled them, the typed projections, blobs, transcripts, tags, an index for every column a projection filters on, the project-id grammar enforced on the v1 projects table by triggers (a rebuild is not expand-only) and as a CHECK on every v2 table, and the backfill of v1 session machine ids from their minting token. */
const V2_STATEMENTS: readonly string[] = [
  `DROP TABLE IF EXISTS _v2_guard_project_id_grammar`,
  `CREATE TABLE _v2_guard_project_id_grammar (ok INTEGER NOT NULL CHECK (ok = 1))`,
  `INSERT INTO _v2_guard_project_id_grammar (ok)
     SELECT CASE WHEN EXISTS (SELECT 1 FROM projects WHERE NOT (${PROJECT_ID_GRAMMAR})) THEN 0 ELSE 1 END`,
  `DROP TABLE _v2_guard_project_id_grammar`,
  `DROP TABLE IF EXISTS _v2_guard_session_machine_id`,
  `CREATE TABLE _v2_guard_session_machine_id (ok INTEGER NOT NULL CHECK (ok = 1))`,
  `INSERT INTO _v2_guard_session_machine_id (ok)
     SELECT CASE WHEN EXISTS (SELECT 1 FROM sessions s WHERE s.machine_id IS NULL
              AND (SELECT machine_id FROM member_tokens WHERE id = s.created_by_token_id) IS NULL) THEN 0 ELSE 1 END`,
  `DROP TABLE _v2_guard_session_machine_id`,
  `CREATE TRIGGER IF NOT EXISTS projects_grammar_insert BEFORE INSERT ON projects
     WHEN NOT (${projectIdGrammar('NEW.project_id')})
     BEGIN SELECT RAISE(ABORT, 'CHECK constraint failed: projects_grammar'); END`,
  `CREATE TRIGGER IF NOT EXISTS projects_grammar_update BEFORE UPDATE OF project_id ON projects
     WHEN NOT (${projectIdGrammar('NEW.project_id')})
     BEGIN SELECT RAISE(ABORT, 'CHECK constraint failed: projects_grammar'); END`,
  `ALTER TABLE events ADD COLUMN producer_adapter TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE events ADD COLUMN producer_version TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE events ADD COLUMN blob_key TEXT`,
  `ALTER TABLE events ADD COLUMN payload_bytes INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE events ADD COLUMN ingest_nonce TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE sessions ADD COLUMN agent TEXT`,
  `ALTER TABLE sessions ADD COLUMN branch TEXT`,
  `ALTER TABLE sessions ADD COLUMN started_at INTEGER`,
  `ALTER TABLE sessions ADD COLUMN ended_at INTEGER`,
  `ALTER TABLE sessions ADD COLUMN origin_path TEXT`,
  `ALTER TABLE sessions ADD COLUMN parent_session_id TEXT`,
  `ALTER TABLE sessions ADD COLUMN parent_reason TEXT`,
  `ALTER TABLE sessions ADD COLUMN facts_event_id TEXT`,
  `CREATE TABLE IF NOT EXISTS blobs (
     project_id  TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     key         TEXT NOT NULL,
     size        INTEGER NOT NULL,
     media_type  TEXT NOT NULL,
     token_id    TEXT NOT NULL,
     received_at INTEGER NOT NULL,
     PRIMARY KEY (project_id, key))`,
  `CREATE INDEX IF NOT EXISTS idx_blobs_token ON blobs (project_id, token_id)`,
  `CREATE TABLE IF NOT EXISTS blob_reservations (
     reservation_id TEXT PRIMARY KEY,
     project_id     TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     key            TEXT NOT NULL,
     token_id       TEXT NOT NULL,
     size           INTEGER NOT NULL,
     expires_at     INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_blob_reservations_token ON blob_reservations (project_id, token_id, expires_at)`,
  `CREATE TABLE IF NOT EXISTS prompt_batches (
     project_id       TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     prompt_id        TEXT NOT NULL,
     session_id       TEXT NOT NULL,
     event_id         TEXT NOT NULL,
     parent_prompt_id TEXT,
     thread_id        TEXT,
     thread_label     TEXT,
     origin           TEXT NOT NULL,
     prompt_kind      TEXT,
     text             TEXT,
     blob_key         TEXT,
     content_hash     TEXT NOT NULL,
     created_at       INTEGER NOT NULL,
     updated_at       INTEGER NOT NULL,
     ended_at         INTEGER,
     token_id         TEXT NOT NULL,
     received_at      INTEGER NOT NULL,
     PRIMARY KEY (project_id, prompt_id))`,
  `CREATE INDEX IF NOT EXISTS idx_prompt_batches_session ON prompt_batches (project_id, session_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS tool_calls (
     project_id              TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     tool_call_id            TEXT NOT NULL,
     session_id              TEXT NOT NULL,
     prompt_id               TEXT,
     event_id                TEXT NOT NULL,
     tool_name               TEXT NOT NULL,
     myco_tool               TEXT,
     myco_op                 TEXT,
     input                   TEXT,
     input_blob_key          TEXT,
     output_preview          TEXT,
     output_blob_key         TEXT,
     success                 INTEGER NOT NULL,
     error_message           TEXT,
     duration_ms             INTEGER,
     files_affected          TEXT,
     canopy_injection_tokens INTEGER,
     created_at              INTEGER NOT NULL,
     token_id                TEXT NOT NULL,
     received_at             INTEGER NOT NULL,
     PRIMARY KEY (project_id, tool_call_id))`,
  `CREATE INDEX IF NOT EXISTS idx_tool_calls_session ON tool_calls (project_id, session_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_tool_calls_tool ON tool_calls (project_id, tool_name, created_at)`,
  `CREATE TABLE IF NOT EXISTS responses (
     project_id   TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     response_id  TEXT NOT NULL,
     session_id   TEXT NOT NULL,
     prompt_id    TEXT,
     event_id     TEXT NOT NULL,
     text         TEXT,
     blob_key     TEXT,
     content_hash TEXT NOT NULL,
     created_at   INTEGER NOT NULL,
     token_id     TEXT NOT NULL,
     received_at  INTEGER NOT NULL,
     PRIMARY KEY (project_id, response_id))`,
  `CREATE INDEX IF NOT EXISTS idx_responses_session ON responses (project_id, session_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_responses_prompt ON responses (project_id, prompt_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS plans (
     project_id   TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     plan_key     TEXT NOT NULL,
     session_id   TEXT NOT NULL,
     event_id     TEXT NOT NULL,
     machine_id   TEXT NOT NULL,
     title        TEXT,
     content      TEXT,
     blob_key     TEXT,
     content_hash TEXT NOT NULL,
     status       TEXT NOT NULL,
     origin_path  TEXT,
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL,
     token_id     TEXT NOT NULL,
     received_at  INTEGER NOT NULL,
     PRIMARY KEY (project_id, plan_key))`,
  `CREATE INDEX IF NOT EXISTS idx_plans_session ON plans (project_id, session_id, updated_at)`,
  `CREATE TABLE IF NOT EXISTS attachments (
     project_id    TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     attachment_id TEXT NOT NULL,
     session_id    TEXT NOT NULL,
     prompt_id     TEXT,
     event_id      TEXT NOT NULL,
     blob_key      TEXT NOT NULL,
     media_type    TEXT NOT NULL,
     byte_size     INTEGER NOT NULL,
     description   TEXT,
     origin_path   TEXT,
     created_at    INTEGER NOT NULL,
     token_id      TEXT NOT NULL,
     received_at   INTEGER NOT NULL,
     PRIMARY KEY (project_id, attachment_id))`,
  `CREATE INDEX IF NOT EXISTS idx_attachments_session ON attachments (project_id, session_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS transcripts (
     project_id        TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     transcript_id     TEXT NOT NULL,
     session_id        TEXT NOT NULL,
     machine_id        TEXT NOT NULL,
     agent             TEXT,
     origin_path       TEXT,
     size              INTEGER NOT NULL DEFAULT 0,
     segment_count     INTEGER NOT NULL DEFAULT 0,
     first_received_at INTEGER NOT NULL,
     last_received_at  INTEGER NOT NULL,
     token_id          TEXT NOT NULL,
     PRIMARY KEY (project_id, transcript_id))`,
  `CREATE INDEX IF NOT EXISTS idx_transcripts_session ON transcripts (project_id, session_id)`,
  `CREATE TABLE IF NOT EXISTS transcript_segments (
     project_id    TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     transcript_id TEXT NOT NULL,
     base_offset   INTEGER NOT NULL,
     length        INTEGER NOT NULL,
     blob_key      TEXT NOT NULL,
     event_id      TEXT NOT NULL,
     created_at    INTEGER NOT NULL,
     received_at   INTEGER NOT NULL,
     token_id      TEXT NOT NULL,
     PRIMARY KEY (project_id, transcript_id, base_offset))`,
  `CREATE TABLE IF NOT EXISTS tags (
     project_id  TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     entity_kind TEXT NOT NULL,
     entity_id   TEXT NOT NULL,
     tag         TEXT NOT NULL,
     PRIMARY KEY (project_id, entity_kind, entity_id, tag))`,
  `CREATE INDEX IF NOT EXISTS idx_tags_tag ON tags (project_id, tag)`,
  `UPDATE sessions SET machine_id = (SELECT machine_id FROM member_tokens WHERE id = sessions.created_by_token_id)
     WHERE machine_id IS NULL`,
];

/** Schema v3: token lineage on `member_tokens` — the predecessor a token succeeded, the root and start of its chain, and the instant of its first authenticated use — with an index over the root for lineage revocation and a partial unique index holding one live successor per predecessor; every existing row is its own root and its lineage started one TTL before it expires. */
const V3_STATEMENTS: readonly string[] = [
  `ALTER TABLE member_tokens ADD COLUMN predecessor_id TEXT`,
  `ALTER TABLE member_tokens ADD COLUMN lineage_root TEXT`,
  `ALTER TABLE member_tokens ADD COLUMN lineage_started_at INTEGER`,
  `ALTER TABLE member_tokens ADD COLUMN first_used_at INTEGER`,
  `CREATE INDEX IF NOT EXISTS idx_member_tokens_lineage ON member_tokens (lineage_root)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_member_tokens_live_successor ON member_tokens (predecessor_id) WHERE revoked_at IS NULL`,
  `UPDATE member_tokens SET lineage_root = id WHERE lineage_root IS NULL`,
  `UPDATE member_tokens SET lineage_started_at = expires_at - ${MEMBER_TOKEN_TTL_MS} WHERE lineage_started_at IS NULL`,
];

/** Schema v4: the ordered path a project's session list reads — sessions carry only their primary key `(project_id, session_id)`, so "newest first" had no index before the read API existed. The key is `first_received_at`, which stays with the first writer: a keyset page over `last_received_at` would skip any session an ingest moves above the cursor between two pages. */
const V4_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_sessions_recent ON sessions (project_id, first_received_at)`,
];

/**
 * Flat membership (#912, model approved in #907). A credential belongs to a
 * MEMBER and a Deployment, not to a project: `project_id` leaves the credential
 * and project scope is resolved per request.
 *
 * The step is guarded at BOTH ends, in the V2 idiom.
 *
 * The opening guard aborts when any existing credential carries a column the
 * backfill cannot place. `machine_id` decides the member — the grouping is
 * `mem_<machine_id>`, so a NULL would fuse every such row into one member,
 * permanently merging distinct humans, which #907 rule 3 forbids reconciling
 * afterwards. `lineage_root` and `lineage_started_at` are nullable at the source,
 * V3 having added them with ADD COLUMN, and NOT NULL at the target. Those rows
 * are also the ones the pipeline already refuses every write, so the guard fails
 * loudly rather than promoting dead credentials into a live identity.
 *
 * The closing guard aborts when the backfill placed fewer credentials than the
 * source holds. The insert is `OR IGNORE` so a re-run after a mid-step failure
 * is idempotent, and `OR IGNORE` cannot tell a duplicate from a constraint it
 * silently declined — a row dropped that way would leave `events.token_id`
 * dangling against a step that reported success. Counting is what makes the
 * difference visible without having to enumerate which constraint fired.
 *
 * BREAK-GLASS.md carries the repair for both.

 * `machine_id` stays nullable past the guard. The guard is a precondition on
 * the BACKFILL — it derives the member grouping from machine identity and has
 * nothing to derive from when the column is NULL. Credentials issued after it
 * take their member from enrollment instead, so the derivation no longer
 * applies, and the pipeline keeps refusing a credential with no machine
 * identity as `no_machine_identity`. A NOT NULL here would make that refusal
 * unreachable while the member, telemetry and both-target contract still carry
 * the code, leaving a refusal no gate could ever exercise.
 *
 * Backfilled credentials are written REVOKED. Preserving a live `token_hash`
 * would let an existing bearer keep authenticating while silently gaining
 * Deployment-wide authority beyond the one project it is pinned to — the silent
 * escalation #912's acceptance forbids. Re-join is the migration path.
 * Attribution history is preserved untouched: `events.token_id` and its
 * siblings continue to resolve, now through `member_credentials`.
 *
 * `machine_claims` is what makes a machine identity belong to ONE member. Every
 * ownership predicate the ingest path applies keys on `machine_id`, not on
 * `member_id` — a continued session, prompt, plan or transcript may only be
 * written by the machine that owns it — so a member free to present any machine
 * identity it likes could append into another member's sessions in every Project
 * of the Deployment. A machine id is a label, not a secret: it appears in
 * `mem_<machine_id>` and in the owner's credential list.
 *
 * The claim is a PRIMARY KEY rather than a check the join performs, so two joins
 * racing for one identity resolve in the database and not in whoever reads first.
 * It is permanent: a machine id regenerates on reinstall or a home wipe, so a
 * genuinely new runtime brings a new identity to claim rather than needing this
 * one released.
 *
 * A revoked member's row is never deleted. `events.token_id` resolves through
 * `member_credentials` to `members`, so removing one would make the history it
 * wrote unattributable — revocation ends what a member can do, not the record of
 * what they did. Only `enrollment_authorities` has a retention sweep: nothing
 * resolves through a spent invitation.
 *
 * Every member may revoke any credential, so `revoked_by` records which one did,
 * by member id, on whichever channel the revocation arrived.
 * A destroy path that does not record its actor leaves denial-of-service by a
 * member indistinguishable from an operator's own action, and flat membership is
 * what puts that in reach of everyone rather than of one owner.
 *
 * Step 48 drops the byte-ceiling CHECK named `member_tokens_quota` from
 * `member_credentials`; `member_tokens`, which nothing writes after this step,
 * keeps its own.
 */
const V5_STATEMENTS: readonly string[] = [
  `DROP TABLE IF EXISTS _v5_guard_credential_backfillable`,
  `CREATE TABLE _v5_guard_credential_backfillable (ok INTEGER NOT NULL CHECK (ok = 1))`,
  `INSERT INTO _v5_guard_credential_backfillable (ok)
     SELECT CASE WHEN EXISTS (
       SELECT 1 FROM member_tokens
        WHERE machine_id IS NULL OR lineage_root IS NULL OR lineage_started_at IS NULL
     ) THEN 0 ELSE 1 END`,
  `DROP TABLE _v5_guard_credential_backfillable`,
  `CREATE TABLE IF NOT EXISTS members (
     id         TEXT PRIMARY KEY,
     label      TEXT,
     created_at INTEGER NOT NULL,
     revoked_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS machine_claims (
     machine_id TEXT PRIMARY KEY,
     member_id  TEXT NOT NULL REFERENCES members(id),
     claimed_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS enrollment_authorities (
     id                TEXT PRIMARY KEY,
     key_hash          TEXT NOT NULL,
     created_at        INTEGER NOT NULL,
     expires_at        INTEGER NOT NULL,
     used_at           INTEGER,
     used_by_runtime   TEXT,
     revoked_at        INTEGER,
     created_by_member TEXT,
     member_id         TEXT REFERENCES members(id))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_enrollment_authorities_hash ON enrollment_authorities (key_hash)`,
  `CREATE TABLE IF NOT EXISTS member_credentials (
     id                 TEXT PRIMARY KEY,
     member_id          TEXT NOT NULL REFERENCES members(id),
     token_hash         TEXT NOT NULL,
     machine_id         TEXT,
     runtime_label      TEXT,
     runtime_kind       TEXT,
     issued_at          INTEGER NOT NULL,
     expires_at         INTEGER NOT NULL,
     revoked_at         INTEGER,
     lineage_root       TEXT NOT NULL,
     lineage_started_at INTEGER NOT NULL,
     predecessor_id     TEXT,
     first_used_at      INTEGER,
     bytes_written      INTEGER NOT NULL DEFAULT 0,
     revoked_by         TEXT,
     CONSTRAINT member_tokens_quota CHECK (bytes_written <= ${RETIRED_CREDENTIAL_BYTE_CEILING}))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_member_credentials_hash ON member_credentials (token_hash)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_member_credentials_live_successor
     ON member_credentials (predecessor_id) WHERE revoked_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_member_credentials_lineage ON member_credentials (lineage_root)`,
  `CREATE INDEX IF NOT EXISTS idx_blob_reservations_credential ON blob_reservations (token_id, expires_at)`,
  `INSERT OR IGNORE INTO members (id, label, created_at, revoked_at)
     SELECT DISTINCT 'mem_' || machine_id, machine_id, 0, NULL FROM member_tokens WHERE machine_id IS NOT NULL`,
  `INSERT OR IGNORE INTO machine_claims (machine_id, member_id, claimed_at)
     SELECT DISTINCT machine_id, 'mem_' || machine_id, 0 FROM member_tokens WHERE machine_id IS NOT NULL`,
  `INSERT OR IGNORE INTO member_credentials
     (id, member_id, token_hash, machine_id, runtime_label, runtime_kind, issued_at, expires_at,
      revoked_at, lineage_root, lineage_started_at, predecessor_id, first_used_at, bytes_written)
     SELECT t.id, 'mem_' || t.machine_id, t.token_hash, t.machine_id, NULL, NULL,
            t.lineage_started_at, t.expires_at,
            COALESCE(t.revoked_at, t.expires_at),
            t.lineage_root, t.lineage_started_at, t.predecessor_id, t.first_used_at, t.bytes_written
       FROM member_tokens t WHERE t.machine_id IS NOT NULL`,
  `DROP TABLE IF EXISTS _v5_guard_backfill_complete`,
  `CREATE TABLE _v5_guard_backfill_complete (ok INTEGER NOT NULL CHECK (ok = 1))`,
  `INSERT INTO _v5_guard_backfill_complete (ok)
     SELECT CASE WHEN (SELECT COUNT(*) FROM member_credentials)
                    >= (SELECT COUNT(*) FROM member_tokens) THEN 1 ELSE 0 END`,
  `DROP TABLE _v5_guard_backfill_complete`,
];

/** The indexes this step creates that a Deployment-wide read seeks by, and the read each serves. */
const V5_DEPLOYMENT_INDEXES: readonly DeploymentIndex[] = [
  { index: 'idx_blob_reservations_credential', read: 'a credential spans every Project in its Deployment; the quota admission looks reservations up by credential' },
];


/**
 * Deployment-held secrets (#961, approved). One row per named secret, holding
 * CIPHERTEXT only.
 *
 * The wrapping key never appears in this table — it is a platform binding. That
 * separation is the whole point: `BREAK-GLASS.md` prescribes direct store access
 * as the recovery path and #907 settled infrastructure control as proof of
 * authority, so store access is a deliberate, routine capability. Plaintext here
 * would make every break-glass operation and every leaked account token a
 * disclosure of every provider key at once.
 *
 * No masked preview is stored. A preview is a truncation of the plaintext, and
 * storing one would put the first and last characters of every credential back
 * into the table this design exists to keep them out of. `describe()` decrypts
 * and returns only the mask, so a preview is derived on demand and never rests.
 *
 * `key_version` is carried from the first row so a later re-wrap can identify which
 * rows are sealed under which key. It does not by itself make rotation
 * non-disruptive: nothing resolves a version back to key material today, so a
 * rotated wrapping key leaves every row unreadable until its credential is
 * re-entered. A slot in that state reports `readable: false` rather than failing
 * the whole surface, so an operator can see what to re-enter. #964 owns rotation.
 */
/**
 * Retention across step 6, stated once rather than per table: three of the four
 * deliberately have none.
 *
 * `deployment_settings`, `project_capabilities` and `deployment_secrets` each hold
 * CURRENT STATE — one row per leaf, per admission, per credential slot. A row is
 * the setting, so pruning one deletes the setting. Their audit lives on the row
 * itself as `updated_by`/`updated_at` rather than in a growing log, which is what
 * makes them bounded by the number of settings rather than by time. No project
 * deletion exists, so no orphan accumulates behind a removed Project either.
 *
 * `step_up_authorities` grew once per mint and its spend path swept finished
 * rows; dormant as of 2026-08-30 (#1036), nothing writes or reads it. The
 * operation an old row authorised keeps its own record on the row it changed.
 */
const V6_STATEMENTS: readonly string[] = [
  /**
   * Deployment Settings, one row per leaf.
   *
   * Keyed by the leaf path the two-tier ledger names (§7.8), so a partial write
   * touches one row and carries its own actor — a whole-document write would make
   * every save look like a change to everything, and an audit trail that cannot
   * say which setting moved is not one.
   */
  `CREATE TABLE IF NOT EXISTS deployment_settings (
     leaf       TEXT PRIMARY KEY,
     value      TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     updated_by TEXT NOT NULL)`,
  /**
   * Per-Project capability admission.
   *
   * State rather than config: a member creates a Project at any time, and it
   * cannot have a settings file that predates it.
   *
   * ABSENCE MEANS DISABLED. This is the inverse of the member-side predicate,
   * where every master gate defaults true and a new project is made capture-only
   * by `reseedCaptureOnly()` writing `false` at provision. There is no equivalent
   * provisioning moment on a Deployment, so the default itself has to carry the
   * property. Any other default silently admits every Project that appears from
   * an ingest to every cost-bearing capability — the auto-adoption #428 exists
   * to prevent.
   */
  `CREATE TABLE IF NOT EXISTS project_capabilities (
     project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     capability TEXT NOT NULL,
     enabled    INTEGER NOT NULL,
     updated_at INTEGER NOT NULL,
     updated_by TEXT NOT NULL,
     PRIMARY KEY (project_id, capability))`,
  /**
   * Step-up authorities (#907), for the operations flat membership does not cover.
   *
   * The same shape as an enrollment authority, and for the same reasons: 256 bits,
   * hashed at rest so the store never holds a replayable value, single-use through
   * one conditional update, expiring, and revocable.
   *
   * `purpose` binds an authority to the class of operation it is minted for. An
   * authority handed out to rotate a provider credential is not one that destroys a
   * Deployment: absent that binding, a member holding the first can perform the
   * second — a confused deputy, and a single token covering all four reads as
   * protection while granting every one of them.
   */
  // Dormant as of 2026-08-30 (#1036): the step-up mechanism left the product and
  // nothing writes or reads these rows. The table stays in the chain — steps are
  // expand-only — and in databases, inert.
  `CREATE TABLE IF NOT EXISTS step_up_authorities (
     id          TEXT PRIMARY KEY,
     key_hash    TEXT NOT NULL,
     purpose     TEXT NOT NULL,
     created_at  INTEGER NOT NULL,
     expires_at  INTEGER NOT NULL,
     used_at     INTEGER,
     used_by     TEXT,
     revoked_at  INTEGER)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_step_up_authorities_hash ON step_up_authorities (key_hash)`,
  `CREATE TABLE IF NOT EXISTS deployment_secrets (
     name        TEXT PRIMARY KEY,
     ciphertext  TEXT NOT NULL,
     iv          TEXT NOT NULL,
     key_version INTEGER NOT NULL,
     updated_at  INTEGER NOT NULL,
     updated_by  TEXT NOT NULL)`,
];


/**
 * Schema v7: the intelligence tables the agent runtime reads and writes.
 *
 * Translated from the 1.4 vault schema (`packages/myco/src/db/schema-ddl.ts`)
 * rather than copied. Three properties of the local vault are wrong on a
 * Deployment that holds many Projects for many members:
 *
 * 1. `project_id` is nullable in sixteen of these tables locally. Here it is NOT
 *    NULL under the grammar CHECK, and every primary key and index leads with it.
 *    A nullable tenancy column is a row belonging to no Project.
 * 2. Ten of them carry `machine_id` / `synced_at` / `received_at`, which are Team
 *    Host sync columns. Team Host is retired, and attribution on a Deployment is
 *    per member, runtime and agent — a narrower thing carried by the run and the
 *    credential, not by a machine name on every row.
 * The six append-only log tables KEEP `INTEGER PRIMARY KEY AUTOINCREMENT`, which
 * SQLite requires to be the whole primary key and so cannot lead with
 * `project_id`. That is deliberate: the id IS the insertion order, and readers
 * page through these with `ORDER BY id` and an `id > ?` cursor. A
 * server-generated text id orders lexicographically, which is not insertion
 * order, and `recorded_at` is second-granular so ties within a run are ordinary.
 * Tenancy on those tables rides `project_id NOT NULL` under the grammar CHECK,
 * the composite foreign key to `agent_runs`, and every index leading with
 * `project_id` — the places it is actually read.
 *
 * `agents` and `agent_tasks` are the deliberate exception: they are Deployment
 * definitions — an agent's provider, model, prompt and tool access, and the task
 * catalogue — not Project data, so they carry no `project_id` and are named in
 * the index gate's Deployment-scoped allowlist.
 */
const V7_STATEMENTS: readonly string[] = [
  /** Agent identity, for attribution and model routing. Deployment-scoped: one agent configuration serves every Project the Deployment holds. */
  `CREATE TABLE IF NOT EXISTS agents (
     id                 TEXT PRIMARY KEY,
     name               TEXT NOT NULL,
     provider           TEXT,
     model              TEXT,
     system_prompt_hash TEXT,
     system_prompt      TEXT,
     config             TEXT,
     source             TEXT NOT NULL DEFAULT 'built-in',
     max_turns          INTEGER,
     timeout_seconds    INTEGER,
     tool_access        TEXT,
     enabled            INTEGER NOT NULL DEFAULT 1,
     created_at         INTEGER NOT NULL,
     updated_at         INTEGER)`,
  /** The task catalogue. Deployment-scoped for the same reason as `agents`: a task definition is not Project data. */
  `CREATE TABLE IF NOT EXISTS agent_tasks (
     id             TEXT PRIMARY KEY,
     agent_id       TEXT NOT NULL REFERENCES agents(id),
     source         TEXT NOT NULL DEFAULT 'built-in',
     display_name   TEXT,
     description    TEXT,
     prompt         TEXT NOT NULL,
     is_default     INTEGER NOT NULL DEFAULT 0,
     tool_overrides TEXT,
     model          TEXT,
     config         TEXT,
     created_at     INTEGER NOT NULL,
     updated_at     INTEGER)`,
  /**
   * The run audit trail.
   *
   * `resumable`, `resume_status`, `resume_mode`, `resumed_at`, `resume_attempts`
   * and `checkpoints` are the resumability machinery a dispatched run needs to
   * survive container replacement. `error` carries the explicit failure record:
   * a run that fails leaves a row saying so, so an empty result is always
   * distinguishable from a failed one.
   */
  `CREATE TABLE IF NOT EXISTS agent_runs (
     project_id         TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     id                 TEXT NOT NULL,
     agent_id           TEXT NOT NULL REFERENCES agents(id),
     task               TEXT,
     instruction        TEXT,
     status             TEXT NOT NULL DEFAULT 'pending',
     harness            TEXT,
     provider           TEXT,
     model              TEXT,
     session_ref        TEXT,
     resumable          INTEGER NOT NULL DEFAULT 0,
     resume_status      TEXT,
     resume_mode        TEXT,
     resumed_at         INTEGER,
     resume_attempts    INTEGER NOT NULL DEFAULT 0,
     checkpoints        TEXT,
     usage_data         TEXT,
     started_at         INTEGER,
     completed_at       INTEGER,
     tokens_used        INTEGER,
     cost_usd           REAL,
     actual_cost_usd    REAL,
     estimated_cost_usd REAL,
     cost_source        TEXT,
     cost_data          TEXT,
     actions_taken      TEXT,
     error              TEXT,
     dry_run            INTEGER NOT NULL DEFAULT 0,
     reasoning_level    TEXT,
     execution_overrides TEXT,
     run_context        TEXT,
     dispatched_by      TEXT REFERENCES member_credentials(id),
     PRIMARY KEY (project_id, id))`,
  /** The single-flight claim reads this: a live run of one task, newest first. */
  `CREATE INDEX IF NOT EXISTS idx_agent_runs_task ON agent_runs (project_id, task, status, started_at)`,
  /**
   * The dispatching credential, led by the credential rather than the Project.
   *
   * A credential spans every Project in its Deployment, and this index exists to
   * serve the foreign key check that runs whenever a credential row is written —
   * a lookup by credential alone. Leading it with `project_id` leaves that check
   * scanning `agent_runs`, which the cost gate observes.
   */
  `CREATE INDEX IF NOT EXISTS idx_agent_runs_credential ON agent_runs (dispatched_by)`,
  `CREATE TABLE IF NOT EXISTS agent_run_events (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id  TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     run_id      TEXT NOT NULL,
     phase_name  TEXT,
     event_type  TEXT NOT NULL,
     tool_name   TEXT,
     outcome     TEXT,
     duration_ms INTEGER,
     payload     TEXT,
     recorded_at INTEGER NOT NULL,
     FOREIGN KEY (project_id, run_id) REFERENCES agent_runs(project_id, id) ON DELETE CASCADE)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_run_events_run ON agent_run_events (project_id, run_id, recorded_at)`,
  /** What a dry run would have written, and how the classifier judged it. */
  `CREATE TABLE IF NOT EXISTS agent_run_write_intents (
     id                 INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id         TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     run_id             TEXT NOT NULL,
     phase_id           TEXT,
     tool_name          TEXT NOT NULL,
     tool_input         TEXT NOT NULL,
     synthetic_output   TEXT NOT NULL,
     stub_id            TEXT,
     classifier_verdict TEXT,
     classifier_reason  TEXT,
     recorded_at        INTEGER NOT NULL,
     FOREIGN KEY (project_id, run_id) REFERENCES agent_runs(project_id, id) ON DELETE CASCADE)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_run_write_intents_run ON agent_run_write_intents (project_id, run_id, recorded_at)`,
  `CREATE TABLE IF NOT EXISTS agent_turns (
     id                  INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id          TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     run_id              TEXT NOT NULL,
     agent_id            TEXT NOT NULL REFERENCES agents(id),
     turn_number         INTEGER NOT NULL,
     tool_name           TEXT NOT NULL,
     tool_input          TEXT,
     tool_output_summary TEXT,
     started_at          INTEGER,
     completed_at        INTEGER,
     FOREIGN KEY (project_id, run_id) REFERENCES agent_runs(project_id, id))`,
  `CREATE INDEX IF NOT EXISTS idx_agent_turns_run ON agent_turns (project_id, run_id, turn_number)`,
  `CREATE TABLE IF NOT EXISTS agent_reports (
     id         INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     run_id     TEXT NOT NULL,
     agent_id   TEXT NOT NULL REFERENCES agents(id),
     action     TEXT NOT NULL,
     summary    TEXT NOT NULL,
     details    TEXT,
     created_at INTEGER NOT NULL,
     FOREIGN KEY (project_id, run_id) REFERENCES agent_runs(project_id, id))`,
  `CREATE INDEX IF NOT EXISTS idx_agent_reports_run ON agent_reports (project_id, run_id, created_at)`,
  /**
   * Per-Project agent state.
   *
   * The primary key leads with `project_id` so the conditional UPDATE behind an
   * atomic read-modify-write addresses exactly one row: a compare-and-swap that
   * could match rows in another Project is not a tenancy boundary.
   */
  `CREATE TABLE IF NOT EXISTS agent_state (
     project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     agent_id   TEXT NOT NULL REFERENCES agents(id),
     key        TEXT NOT NULL,
     value      TEXT NOT NULL,
     updated_at INTEGER NOT NULL,
     PRIMARY KEY (project_id, agent_id, key))`,
  /**
   * Spores — the durable observations recall reads.
   *
   * `prompt_batch_id` becomes `prompt_id`: a batch on a Deployment is identified
   * by `(project_id, prompt_id)`, and the local integer row id has no meaning
   * once batches arrive from many members.
   */
  `CREATE TABLE IF NOT EXISTS spores (
     project_id       TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     id               TEXT NOT NULL,
     agent_id         TEXT NOT NULL REFERENCES agents(id),
     session_id       TEXT,
     prompt_id        TEXT,
     observation_type TEXT NOT NULL,
     status           TEXT NOT NULL DEFAULT 'active',
     content          TEXT NOT NULL,
     context          TEXT,
     importance       INTEGER NOT NULL DEFAULT 5,
     file_path        TEXT,
     tags             TEXT,
     content_hash     TEXT,
     properties       TEXT,
     created_at       INTEGER NOT NULL,
     updated_at       INTEGER,
     embedded         INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (project_id, id),
     FOREIGN KEY (project_id, session_id) REFERENCES sessions(project_id, session_id))`,
  `CREATE INDEX IF NOT EXISTS idx_spores_status ON spores (project_id, status, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_spores_type ON spores (project_id, observation_type, created_at)`,
  /** Rows the embedding reconciler still owes work for; partial so the scan is the backlog itself. */
  `CREATE INDEX IF NOT EXISTS idx_spores_unembedded ON spores (project_id, created_at) WHERE embedded = 0`,
  /** Supersede and consolidate lineage. Data is never deleted, so the event is the record of what replaced what. */
  `CREATE TABLE IF NOT EXISTS resolution_events (
     project_id   TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     id           TEXT NOT NULL,
     agent_id     TEXT NOT NULL REFERENCES agents(id),
     spore_id     TEXT NOT NULL,
     action       TEXT NOT NULL,
     new_spore_id TEXT,
     reason       TEXT,
     session_id   TEXT,
     created_at   INTEGER NOT NULL,
     PRIMARY KEY (project_id, id),
     FOREIGN KEY (project_id, spore_id) REFERENCES spores(project_id, id))`,
  `CREATE INDEX IF NOT EXISTS idx_resolution_events_spore ON resolution_events (project_id, spore_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS skill_candidates (
     project_id            TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     id                    TEXT NOT NULL,
     agent_id              TEXT NOT NULL REFERENCES agents(id),
     topic                 TEXT NOT NULL,
     rationale             TEXT NOT NULL,
     confidence            REAL NOT NULL DEFAULT 0.0,
     status                TEXT NOT NULL DEFAULT 'identified',
     source_ids            TEXT NOT NULL DEFAULT '[]',
     skill_id              TEXT,
     supersedes            TEXT,
     evidence_bundle_id    TEXT,
     quality_score         REAL,
     quality_failures      TEXT NOT NULL DEFAULT '[]',
     coverage_matches      TEXT NOT NULL DEFAULT '[]',
     last_reconciled_at    INTEGER,
     reconciliation_reason TEXT,
     created_at            INTEGER NOT NULL,
     updated_at            INTEGER NOT NULL,
     approved_at           INTEGER,
     PRIMARY KEY (project_id, id))`,
  `CREATE INDEX IF NOT EXISTS idx_skill_candidates_status ON skill_candidates (project_id, status, created_at)`,
  `CREATE TABLE IF NOT EXISTS skill_records (
     project_id   TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     id           TEXT NOT NULL,
     agent_id     TEXT NOT NULL REFERENCES agents(id),
     name         TEXT NOT NULL,
     display_name TEXT NOT NULL,
     description  TEXT NOT NULL,
     status       TEXT NOT NULL DEFAULT 'active',
     embedded     INTEGER NOT NULL DEFAULT 0,
     generation   INTEGER NOT NULL DEFAULT 1,
     candidate_id TEXT,
     source_ids   TEXT NOT NULL DEFAULT '[]',
     path         TEXT NOT NULL,
     usage_count  INTEGER NOT NULL DEFAULT 0,
     last_used_at INTEGER,
     created_at   INTEGER NOT NULL,
     updated_at   INTEGER NOT NULL,
     properties   TEXT NOT NULL DEFAULT '{}',
     PRIMARY KEY (project_id, id),
     FOREIGN KEY (project_id, candidate_id) REFERENCES skill_candidates(project_id, id))`,
  /** A skill name is one skill within a Project; two Projects may each hold their own. */
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_skill_records_name ON skill_records (project_id, name)`,
  `CREATE TABLE IF NOT EXISTS skill_lineage (
     project_id       TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     id               TEXT NOT NULL,
     skill_id         TEXT NOT NULL,
     generation       INTEGER NOT NULL,
     action           TEXT NOT NULL,
     rationale        TEXT NOT NULL,
     source_ids_added TEXT NOT NULL DEFAULT '[]',
     content_snapshot TEXT NOT NULL,
     created_at       INTEGER NOT NULL,
     PRIMARY KEY (project_id, id),
     FOREIGN KEY (project_id, skill_id) REFERENCES skill_records(project_id, id))`,
  `CREATE INDEX IF NOT EXISTS idx_skill_lineage_skill ON skill_lineage (project_id, skill_id, generation)`,
  `CREATE TABLE IF NOT EXISTS skill_usage (
     project_id  TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     id          TEXT NOT NULL,
     skill_id    TEXT NOT NULL,
     session_id  TEXT NOT NULL,
     detected_at INTEGER NOT NULL,
     PRIMARY KEY (project_id, id),
     FOREIGN KEY (project_id, skill_id) REFERENCES skill_records(project_id, id),
     FOREIGN KEY (project_id, session_id) REFERENCES sessions(project_id, session_id))`,
  `CREATE INDEX IF NOT EXISTS idx_skill_usage_skill ON skill_usage (project_id, skill_id, detected_at)`,
  /** The current digest per tier. Derived: regenerated under the 2.0 schema rather than migrated. */
  `CREATE TABLE IF NOT EXISTS digest_extracts (
     project_id     TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     id             TEXT NOT NULL,
     agent_id       TEXT NOT NULL REFERENCES agents(id),
     tier           INTEGER NOT NULL,
     content        TEXT NOT NULL,
     substrate_hash TEXT,
     generated_at   INTEGER NOT NULL,
     PRIMARY KEY (project_id, id))`,
  `CREATE INDEX IF NOT EXISTS idx_digest_extracts_tier ON digest_extracts (project_id, tier, generated_at)`,
  /**
   * One current digest per agent and tier within a Project.
   *
   * The writer is a read-then-update-or-insert keyed on that triple, so the
   * uniqueness is what makes it address a single row. Without it two concurrent
   * digest runs each insert and both survive as current, and a reader receives
   * two answers to a question that has one. The 1.4 vault splits this across two
   * partial indexes to key a nullable `project_id`; NOT NULL collapses them.
   */
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_digest_extracts_project_agent_tier ON digest_extracts (project_id, agent_id, tier)`,
  `CREATE TABLE IF NOT EXISTS digest_extract_revisions (
     id                 INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id         TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     agent_id           TEXT NOT NULL,
     tier               INTEGER NOT NULL,
     content            TEXT NOT NULL,
     metadata           TEXT,
     run_id             TEXT,
     parent_revision_id INTEGER REFERENCES digest_extract_revisions(id),
     created_at         INTEGER NOT NULL,
     FOREIGN KEY (project_id, run_id) REFERENCES agent_runs(project_id, id) ON DELETE SET NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_digest_extract_revisions_tier ON digest_extract_revisions (project_id, tier, created_at)`,
  /**
   * Generated Cortex instructions.
   *
   * A nullable `project_id` needs two partial unique indexes to key this table,
   * one for rows with a project and one for rows without. With the column NOT
   * NULL the whole arrangement collapses into the primary key.
   */
  `CREATE TABLE IF NOT EXISTS cortex_instructions (
     project_id    TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     id            TEXT NOT NULL,
     agent_id      TEXT NOT NULL,
     content       TEXT NOT NULL,
     input_hash    TEXT NOT NULL,
     source_run_id TEXT,
     generated_at  INTEGER NOT NULL,
     PRIMARY KEY (project_id, id))`,
  /**
   * Git provenance for a capture point.
   *
   * `identity_key` is globally UNIQUE locally, where one vault serves one Project.
   * On a Deployment it is unique WITHIN a Project: a global constraint would let
   * one Project's key refuse another Project's row.
   */
  `CREATE TABLE IF NOT EXISTS knowledge_git_provenance (
     id                       INTEGER PRIMARY KEY AUTOINCREMENT,
     project_id               TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     identity_key             TEXT NOT NULL,
     session_id               TEXT,
     prompt_id                TEXT,
     capture_point            TEXT NOT NULL,
     captured_at              INTEGER NOT NULL,
     project_root             TEXT,
     branch                   TEXT,
     head_sha                 TEXT,
     upstream_ref             TEXT,
     upstream_sha             TEXT,
     production_ref           TEXT,
     production_sha           TEXT,
     is_dirty                 INTEGER NOT NULL DEFAULT 0,
     staged_count             INTEGER NOT NULL DEFAULT 0,
     unstaged_count           INTEGER NOT NULL DEFAULT 0,
     untracked_count          INTEGER NOT NULL DEFAULT 0,
     changed_paths_json       TEXT,
     tracked_blob_hashes_json TEXT,
     patch_ids_json           TEXT,
     status_hash              TEXT NOT NULL,
     evidence_json            TEXT,
     error                    TEXT,
     created_at               INTEGER NOT NULL,
     FOREIGN KEY (project_id, session_id) REFERENCES sessions(project_id, session_id))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_git_provenance_identity ON knowledge_git_provenance (project_id, identity_key)`,
  /** Release state per namespaced record. `identity_key` is scoped to the Project for the same reason as git provenance. */
  `CREATE TABLE IF NOT EXISTS knowledge_release_state (
     project_id        TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     id                TEXT NOT NULL,
     identity_key      TEXT NOT NULL,
     namespace         TEXT NOT NULL,
     record_id         TEXT NOT NULL,
     source_session_id TEXT,
     source_prompt_id  TEXT,
     state             TEXT NOT NULL,
     confidence        TEXT NOT NULL,
     basis_kind        TEXT,
     basis_ref         TEXT,
     basis_sha         TEXT,
     release_pr_number INTEGER,
     reason            TEXT,
     evidence_json     TEXT,
     checked_at        INTEGER NOT NULL,
     created_at        INTEGER NOT NULL,
     updated_at        INTEGER,
     PRIMARY KEY (project_id, id),
     FOREIGN KEY (project_id, source_session_id) REFERENCES sessions(project_id, session_id))`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_release_state_identity ON knowledge_release_state (project_id, identity_key)`,
];

/** The indexes this step creates that a Deployment-wide read seeks by, and the read each serves. */
const V7_DEPLOYMENT_INDEXES: readonly DeploymentIndex[] = [
  { index: 'idx_agent_runs_credential', read: 'the foreign key on a run\'s dispatching credential is checked by credential alone' },
];


/**
 * v8: a member's GitHub identity, and the one-time authority that links it.
 *
 * `members.github_id` is the numeric account id as text, unique across members;
 * the OAuth session's `sub` is looked up here on every dashboard request.
 * `identity_link_authorities` is the enrollment-authority shape a third time:
 * minted by a member credential, hashed at rest, spent once by the signed-in
 * account that proves itself.
 */
const V8_STATEMENTS: readonly string[] = [
  `ALTER TABLE members ADD COLUMN github_id TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_members_github_id ON members (github_id)`,
  `CREATE TABLE IF NOT EXISTS identity_link_authorities (
     id          TEXT PRIMARY KEY,
     key_hash    TEXT NOT NULL,
     member_id   TEXT NOT NULL REFERENCES members(id),
     created_at  INTEGER NOT NULL,
     expires_at  INTEGER NOT NULL,
     used_at     INTEGER,
     used_by     TEXT,
     revoked_at  INTEGER)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_identity_link_authorities_hash ON identity_link_authorities (key_hash)`,
];

/**
 * v9: access administration. Every revocation names who; External Agent grants;
 * the indexes a Deployment-wide credential list and activity read run on.
 */
const V9_STATEMENTS: readonly string[] = [
  `ALTER TABLE members ADD COLUMN revoked_by TEXT`,
  `ALTER TABLE enrollment_authorities ADD COLUMN revoked_by TEXT`,
  `ALTER TABLE identity_link_authorities ADD COLUMN revoked_by TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_member_credentials_started ON member_credentials (lineage_started_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_member_credentials_member ON member_credentials (member_id, revoked_at)`,
  `CREATE INDEX IF NOT EXISTS idx_events_token_only ON events (token_id, created_at, event_id)`,
  `CREATE TABLE IF NOT EXISTS external_grants (
     id           TEXT PRIMARY KEY,
     project_id   TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     key_hash     TEXT NOT NULL,
     label        TEXT,
     created_by   TEXT NOT NULL,
     created_at   INTEGER NOT NULL,
     last_used_at INTEGER,
     revoked_at   INTEGER,
     revoked_by   TEXT,
     rotated_to   TEXT)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_external_grants_hash ON external_grants (key_hash)`,
  `CREATE INDEX IF NOT EXISTS idx_external_grants_project ON external_grants (project_id, created_at, id)`,
];

/** The indexes this step creates that a Deployment-wide read seeks by, and the read each serves. */
const V9_DEPLOYMENT_INDEXES: readonly DeploymentIndex[] = [
  { index: 'idx_external_grants_hash', read: 'a grant key authenticates by its hash before any Project is known' },
];

/**
 * v10: project archival. An archived project refuses capture and leaves the
 * default listings; its history and attribution stay. `archived_by` names who.
 */
const V10_STATEMENTS: readonly string[] = [
  `ALTER TABLE projects ADD COLUMN archived_at INTEGER`,
  `ALTER TABLE projects ADD COLUMN archived_by TEXT`,
];

/**
 * v11: the built-in `user` agent. Spores a member records through the MCP
 * tools carry this agent, as they do in 1.4; seeding it here keeps the tool
 * path a reader of `agents`, never a writer.
 */
const V11_STATEMENTS: readonly string[] = [
  `INSERT OR IGNORE INTO agents (id, name, source, enabled, created_at) VALUES ('user', 'User (MCP)', 'built-in', 1, 0)`,
];

/**
 * v12: a session's title and summary, written on the Deployment once the session
 * has ended. `titled_at` records the attempt, made at most once per session.
 */
const V12_STATEMENTS: readonly string[] = [
  `ALTER TABLE sessions ADD COLUMN title TEXT`,
  `ALTER TABLE sessions ADD COLUMN summary TEXT`,
  `ALTER TABLE sessions ADD COLUMN titled_at INTEGER`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_titled ON sessions (project_id, titled_at)`,
  `CREATE INDEX IF NOT EXISTS idx_prompt_batches_first ON prompt_batches (project_id, session_id, created_at, prompt_id)`,
];

/**
 * v13: the backup index and the Deployment's lineage id. A backup artifact in
 * the object store is described by one row here; the lineage id names THIS
 * Deployment in every artifact header, so a restore can refuse a foreign dump
 * unless the operator deliberately adopts it.
 */
const V13_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS backups (
     id             TEXT PRIMARY KEY,
     key            TEXT NOT NULL,
     created_at     INTEGER NOT NULL,
     size_bytes     INTEGER NOT NULL,
     counts_json    TEXT NOT NULL,
     schema_version INTEGER NOT NULL,
     producer       TEXT NOT NULL,
     pinned         INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS idx_backups_created ON backups (created_at, id)`,
  `INSERT OR IGNORE INTO schema_meta (key, value) VALUES ('deployment_id', lower(hex(randomblob(16))))`,
];

/**
 * v14: the session page reads a session as turns — each prompt with the tool
 * calls, responses, attachments and steering children that name it — and the
 * session rail reads per-session activity. These indexes serve those reads:
 * the child tables by `(session, prompt)`, prompt batches by origin within a
 * session, and a prompt's steering children by their parent.
 */
const V14_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_tool_calls_prompt ON tool_calls (project_id, session_id, prompt_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_attachments_prompt ON attachments (project_id, session_id, prompt_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_prompt_batches_turns ON prompt_batches (project_id, session_id, origin, created_at, prompt_id)`,
  `CREATE INDEX IF NOT EXISTS idx_prompt_batches_parent ON prompt_batches (project_id, session_id, parent_prompt_id)`,
];

/**
 * v15: a plan names the prompt it came from and the member behind its last
 * administrative edit; a session names the member who asked for its title.
 * `prompt_id` serves the turn body; `updated_by` and `titled_by` are NULL when
 * the last write came from a capture event or the automatic titling attempt.
 */
const V15_STATEMENTS: readonly string[] = [
  `ALTER TABLE plans ADD COLUMN prompt_id TEXT`,
  `ALTER TABLE plans ADD COLUMN updated_by TEXT`,
  `ALTER TABLE sessions ADD COLUMN titled_by TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_plans_prompt ON plans (project_id, session_id, prompt_id, updated_at)`,
];

const V16_STATEMENTS: readonly string[] = [
  `ALTER TABLE agent_runs ADD COLUMN queued_at INTEGER`,
  `ALTER TABLE agent_runs ADD COLUMN held_by TEXT`,
  `ALTER TABLE agent_runs ADD COLUMN dispatch_spec TEXT`,
];

/**
 * v17: what the prompt hook is served. One row per (session, prompt hash)
 * carries the spore ids that went into that prompt, so a spore is served once
 * per session and one prompt content is served once per session.
 *
 * The row names a session and a prompt and holds NO foreign key to either: the
 * prompt hook answers before the prompt event lands on the server, so a record
 * may precede its prompt. A key to `sessions` or `prompt_batches` refuses the
 * common case.
 *
 * The successor index serves the predecessor read, which scans
 * `resolution_events` by the spore a supersede or consolidate produced.
 */
const V17_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS spore_injections (
     project_id  TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     session_id  TEXT NOT NULL,
     prompt_id   TEXT NOT NULL,
     prompt_hash TEXT NOT NULL,
     spore_ids   TEXT NOT NULL,
     created_at  INTEGER NOT NULL,
     PRIMARY KEY (project_id, session_id, prompt_hash))`,
  `CREATE INDEX IF NOT EXISTS idx_spore_injections_session ON spore_injections (project_id, session_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_spore_injections_prompt ON spore_injections (project_id, session_id, prompt_id)`,
  `CREATE INDEX IF NOT EXISTS idx_resolution_events_successor ON resolution_events (project_id, new_spore_id, created_at)`,
];

/**
 * v18: what a session is served once. One row per (session, kind) carries a
 * contributor a session receives at most once — the plan-intent nudge today —
 * so a second prompt of the same session serves it nothing.
 *
 * The row names a session and holds NO foreign key to it: the prompt hook
 * answers before the session's own event lands on the server, so a record may
 * precede the session it names. A key to `sessions` refuses the common case.
 */
const V18_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS session_injections (
     project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     session_id TEXT NOT NULL,
     kind       TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (project_id, session_id, kind))`,
];

/** Candidate revisions and authenticated member attribution. */
const V23_STATEMENTS: readonly string[] = [
  `ALTER TABLE skill_candidates ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE skill_candidates ADD COLUMN reviewed_at INTEGER`,
  `ALTER TABLE skill_candidates ADD COLUMN reviewed_by TEXT`,
  `ALTER TABLE skill_candidates ADD COLUMN approved_by TEXT`,
];

/**
 * v24: the principal behind a spore or resolution write.
 *
 * `agent_id` names the actor class — the built-in `user` agent for a member,
 * the run's agent for a run — and `author` names the instance: the member id
 * behind a member's tool call, the run id behind a run's. A row written before
 * this step has no principal to name and stays null; every later write names
 * one. An External Agent grant takes the same column when its write surface
 * lands (#1149).
 */
const V24_STATEMENTS: readonly string[] = [
  `ALTER TABLE spores ADD COLUMN author TEXT`,
  `ALTER TABLE resolution_events ADD COLUMN author TEXT`,
];

/**
 * v25: grants expire, and a write may cite a pull request or a commit.
 *
 * `external_grants.expires_at` is the instant a grant stops authenticating;
 * every row carries one — rows issued before this step take a 90-day window
 * from their issue, the literal here so the migration cannot drift from a
 * code constant. The partial index is the expiry job's scan over live rows.
 * `provenance_kind` / `provenance_ref` name what a spore or resolution cites
 * beside its session — `pr` or `commit`, and the reference — for a writer
 * such as an External Agent grant that has no session to name (#1149).
 */
const V25_STATEMENTS: readonly string[] = [
  `ALTER TABLE external_grants ADD COLUMN expires_at INTEGER`,
  `UPDATE external_grants SET expires_at = created_at + 7776000000 WHERE expires_at IS NULL`,
  `ALTER TABLE spores ADD COLUMN provenance_kind TEXT`,
  `ALTER TABLE spores ADD COLUMN provenance_ref TEXT`,
  `ALTER TABLE resolution_events ADD COLUMN provenance_kind TEXT`,
  `ALTER TABLE resolution_events ADD COLUMN provenance_ref TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_external_grants_expiry ON external_grants (expires_at) WHERE revoked_at IS NULL`,
];

/** The indexes this step creates that a Deployment-wide read seeks by, and the read each serves. */
const V25_DEPLOYMENT_INDEXES: readonly DeploymentIndex[] = [
  { index: 'idx_external_grants_expiry', read: 'grant expiry sweeps the Deployment' },
];

/**
 * v26: a role on every member and on every invite, and an invite that names
 * its Project.
 *
 * `members.role` is `admin` or `member`, held by a CHECK; every row before
 * this step is an admin, which is what flat membership meant.
 * `enrollment_authorities.role` is the role a redeemed invite confers, minted
 * explicitly and held to the same two values by `auth/roles.ts` (the
 * migration grammar probe inserts placeholder text into every column of a
 * table with a `project_id`, so that table carries no role CHECK). `project_id` is
 * the Project a sandbox's join code is bound to, null for a person's invite.
 * The index on `expires_at` serves the invite-expiry job's scan (#1158).
 */
const V26_STATEMENTS: readonly string[] = [
  `ALTER TABLE members ADD COLUMN role TEXT NOT NULL DEFAULT 'admin' CHECK (role IN ('admin', 'member'))`,
  `ALTER TABLE enrollment_authorities ADD COLUMN role TEXT NOT NULL DEFAULT 'admin'`,
  `ALTER TABLE enrollment_authorities ADD COLUMN project_id TEXT CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id)`,
  `CREATE INDEX IF NOT EXISTS idx_enrollment_authorities_finished ON enrollment_authorities (expires_at)`,
];

/**
 * v27: the agent-line projection, plans in an injection's record, and the
 * remote → Project leg of Project Resolution.
 *
 * `spores.agent_line` is the ≈40-token trigger → guidance projection injection
 * and search previews render in place of the Markdown; null until derived, and
 * the partial index is the derivation backlog. `spore_injections.plan_ids`
 * records the plans served beside the spores, so a plan served once is not
 * served again. `project_remotes` binds a normalized git remote to exactly one
 * Project: the remote is the key, so one remote names at most one Project and
 * two remotes never merge by accident (#1150).
 */
const V27_STATEMENTS: readonly string[] = [
  `ALTER TABLE spores ADD COLUMN agent_line TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_spores_underived ON spores (project_id, created_at) WHERE agent_line IS NULL`,
  `ALTER TABLE spore_injections ADD COLUMN plan_ids TEXT`,
  `CREATE TABLE IF NOT EXISTS project_remotes (
     remote        TEXT PRIMARY KEY,
     project_id    TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     first_seen_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_project_remotes_project ON project_remotes (project_id)`,
];

/**
 * v28: the server-side parse of transcripts, a plan's source, and session
 * tombstones.
 *
 * A transcript's parse is a resumable job: `parsed_offset` is the byte the
 * next pass starts from, `parser_version` the parser that produced the rows
 * before it, `parse_error` / `parse_failed_at` the terminal fault that stops
 * the cursor, and the partial index the backlog of transcripts with bytes
 * still unparsed. `fidelity` is what the parser could recover for this
 * harness; `role` separates a subagent sibling from the primary transcript;
 * `head_hash` is the digest of the first bytes, the integrity gate a re-ship
 * at offset 0 is judged against. `plans.source` is the channel a plan version
 * arrived through. `session_tombstones` names a session the Deployment refuses
 * to hold again: every write to it is refused and every read omits it (#1147).
 */
const V28_STATEMENTS: readonly string[] = [
  `ALTER TABLE transcripts ADD COLUMN parsed_offset INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE transcripts ADD COLUMN parsed_at INTEGER`,
  `ALTER TABLE transcripts ADD COLUMN parser_version INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE transcripts ADD COLUMN parse_error TEXT`,
  `ALTER TABLE transcripts ADD COLUMN parse_failed_at INTEGER`,
  `ALTER TABLE transcripts ADD COLUMN fidelity TEXT`,
  `ALTER TABLE transcripts ADD COLUMN role TEXT NOT NULL DEFAULT 'primary'`,
  `ALTER TABLE transcripts ADD COLUMN head_hash TEXT`,
  `CREATE INDEX IF NOT EXISTS idx_transcripts_unparsed ON transcripts (project_id, last_received_at) WHERE parsed_offset < size AND parse_error IS NULL`,
  `ALTER TABLE plans ADD COLUMN source TEXT`,
  `CREATE TABLE IF NOT EXISTS session_tombstones (
     project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     session_id TEXT NOT NULL,
     reason     TEXT,
     created_at INTEGER NOT NULL,
     created_by TEXT NOT NULL,
     PRIMARY KEY (project_id, session_id))`,
];

/**
 * v29: every External Agent grant has its `agents` row.
 *
 * A grant's writes carry the grant id as `agent_id`, which `spores` and
 * `resolution_events` hold as a foreign key into `agents`; a grant issued
 * before that surface existed has no such row and would fail its first write.
 * This step gives every grant the row a mint now creates beside it (#1149).
 */
const V29_STATEMENTS: readonly string[] = [
  `INSERT INTO agents (id, name, source, enabled, created_at, updated_at)
     SELECT id, COALESCE(label, 'External agent'), 'grant', 1, created_at, created_at
       FROM external_grants
      WHERE id NOT IN (SELECT id FROM agents)`,
];

/**
 * v30: blob references are indexed, and a transcript parse carries its open turn.
 *
 * Every table that names a blob carries `(project_id, blob_key)`, the read the
 * orphan sweep and retention make for each key they consider; without it that
 * sweep is a scan of every holder table per candidate on every tick.
 * `transcripts.open_prompt_id` names the prompt whose turn a stopped parse
 * pass left open, so the resumed pass attributes the rest of that turn to it
 * and never to a prompt the session received in between (#1147).
 */
const V30_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_transcript_segments_blob_key ON transcript_segments (project_id, blob_key)`,
  `CREATE INDEX IF NOT EXISTS idx_prompt_batches_blob_key ON prompt_batches (project_id, blob_key)`,
  `CREATE INDEX IF NOT EXISTS idx_responses_blob_key ON responses (project_id, blob_key)`,
  `CREATE INDEX IF NOT EXISTS idx_plans_blob_key ON plans (project_id, blob_key)`,
  `CREATE INDEX IF NOT EXISTS idx_attachments_blob_key ON attachments (project_id, blob_key)`,
  `ALTER TABLE transcripts ADD COLUMN open_prompt_id TEXT`,
];

/** Prompt coverage rows ordered within their Project by creation and canonical prompt id. */
const V31_STATEMENTS: readonly string[] = [
  `ALTER TABLE prompt_batches ADD COLUMN processed INTEGER NOT NULL DEFAULT 0`,
  `CREATE INDEX IF NOT EXISTS idx_prompt_batches_unprocessed ON prompt_batches (project_id, processed, created_at, prompt_id)`,
];

/**
 * Step 32: the import lane of the transcript backlog (#1148).
 *
 * `transcripts.imported_at` is NULL for a transcript a hook shipped and the
 * import instant for one `myco import` shipped; a later hook segment clears it.
 * The parse orders its backlog live first, then imported, and the partial
 * index serves that order as a seek over transcripts that still owe a pass.
 * Its predicate is the one term every form of the parse's WHERE implies.
 */
const V32_STATEMENTS: readonly string[] = [
  `ALTER TABLE transcripts ADD COLUMN imported_at INTEGER`,
  `CREATE INDEX IF NOT EXISTS idx_transcripts_backlog ON transcripts (imported_at, last_received_at, transcript_id) WHERE parsed_offset < size`,
];

/** The indexes this step creates that a Deployment-wide read seeks by, and the read each serves. */
const V32_DEPLOYMENT_INDEXES: readonly DeploymentIndex[] = [
  { index: 'idx_transcripts_backlog', read: 'the transcript parse backlog is ordered across the Deployment, live before imported' },
];

/**
 * Step 33: the lease a worker holds on a run (#1151).
 *
 * `agent_runs.leased_by` names the member credential of the worker that
 * claimed the run and `lease_expires_at` when that claim lapses unless the
 * worker renews it; the lease sweep requeues a run whose lease lapsed. One
 * index serves the claim, queued runs across the Deployment in queue order;
 * the other serves the foreign key and the worker liveness read, runs by the
 * credential that holds them, as `idx_agent_runs_credential` does for the
 * dispatching credential.
 */
const V33_STATEMENTS: readonly string[] = [
  `ALTER TABLE agent_runs ADD COLUMN leased_by TEXT REFERENCES member_credentials(id)`,
  `ALTER TABLE agent_runs ADD COLUMN lease_expires_at INTEGER`,
  `CREATE INDEX IF NOT EXISTS idx_agent_runs_claimable ON agent_runs (status, queued_at)`,
  `CREATE INDEX IF NOT EXISTS idx_agent_runs_lease ON agent_runs (leased_by, lease_expires_at)`,
];

/** The indexes this step creates that a Deployment-wide read seeks by, and the read each serves. */
const V33_DEPLOYMENT_INDEXES: readonly DeploymentIndex[] = [
  { index: 'idx_agent_runs_claimable', read: 'a worker claims the next queued run across the Deployment, in queue order' },
  { index: 'idx_agent_runs_lease', read: 'the lease foreign key is checked by credential alone, and worker liveness reads leases by the credential that holds them' },
];

/**
 * Step 34: the order a session list is actually read in (#1148).
 *
 * A session's receipt records when the Deployment learned of it, which is a
 * different instant from when it ran; the two coincide only for live capture.
 * Every read that shows recent work — the session list, the activity feed —
 * therefore orders by `COALESCE(started_at, first_received_at)`, and no index
 * spoke that expression: the planner reached the rows by `project_id` alone and
 * sorted them, which is a temp b-tree over every session in the project on each
 * page. The index carries the expression itself, and `session_id` after it so
 * the keyset page's tie-break is part of the same seek rather than a second
 * sort.
 */
const V34_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_sessions_occurred ON sessions (project_id, COALESCE(started_at, first_received_at), session_id)`,
  `DROP INDEX IF EXISTS idx_sessions_recent`,
];

/** Original transcript header metadata retained across parse windows. */
const V35_STATEMENTS: readonly string[] = [
  `ALTER TABLE transcripts ADD COLUMN parser_context TEXT`,
];

/** Durable automatic title requests recorded by live session-end admission. */
const V36_STATEMENTS: readonly string[] = [
  `ALTER TABLE sessions ADD COLUMN titling_requested_at INTEGER`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_pending_title ON sessions (project_id, titling_requested_at, session_id)
    WHERE titling_requested_at IS NOT NULL AND titled_at IS NULL AND title IS NULL`,
];


/** Artifact ownership and atomic progress for restoring insertion-ordered history. */
const V37_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS backup_restore_progress (
    table_name TEXT PRIMARY KEY,
    artifact_hash TEXT NOT NULL,
    next_row INTEGER NOT NULL CHECK (next_row >= 0),
    verified INTEGER NOT NULL DEFAULT 1 CONSTRAINT backup_restore_rows_match CHECK (verified = 1)
  )`,
];

/**
 * v38: partial `(project_id, key)` indexes on `tool_calls.input_blob_key`,
 * `tool_calls.output_blob_key` and `events.blob_key`, each over the rows that
 * hold a key. The held check in `core/blob-references.ts` reads every
 * catalogue reference through an index of this shape.
 */
const V38_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_tool_calls_input_blob_key ON tool_calls (project_id, input_blob_key) WHERE input_blob_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_tool_calls_output_blob_key ON tool_calls (project_id, output_blob_key) WHERE output_blob_key IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_events_blob_key ON events (project_id, blob_key) WHERE blob_key IS NOT NULL`,
];

/** v39: `sessions.ended_by` names the member whose End session ended the session; NULL for an end an agent's hook or an import applied, and cleared when a newer captured turn reopens the session. */
const V39_STATEMENTS: readonly string[] = [
  `ALTER TABLE sessions ADD COLUMN ended_by TEXT`,
];

/**
 * v40: a session that names no agent takes the one agent its own transcripts
 * name. A session whose transcripts name no agent, or more than one, is left
 * as it is, and a session that already names an agent is never touched.
 */
const V40_STATEMENTS: readonly string[] = [
  `UPDATE sessions SET agent = (
     SELECT MIN(t.agent) FROM transcripts t
      WHERE t.project_id = sessions.project_id AND t.session_id = sessions.session_id AND t.agent IS NOT NULL)
   WHERE agent IS NULL
     AND (SELECT COUNT(DISTINCT t.agent) FROM transcripts t
           WHERE t.project_id = sessions.project_id AND t.session_id = sessions.session_id AND t.agent IS NOT NULL) = 1`,
];

/**
 * v41: `backups.sha256` is the lowercase hex SHA-256 of the artifact bytes the
 * backup writer stored, recorded with the row. An existing row keeps NULL: its
 * expected digest is unknown, and none is derived from the bytes held now.
 */
const V41_STATEMENTS: readonly string[] = [
  `ALTER TABLE backups ADD COLUMN sha256 TEXT CHECK (sha256 IS NULL OR (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'))`,
];

/**
 * v42: the object lifecycle.
 *
 * - `blobs.generation` names the stored object a row registered: `<project>/<key>~<generation>`, a lowercase UUID the
 *   upload's own reservation minted. NULL names the object at `<project>/<key>`, which only rows registered before this
 *   step carry.
 * - `object_releases` journals stored objects nothing registers, each by its physical key, until a store delete of it is
 *   acknowledged.
 * - `blob_release_candidates` and `backup_release_candidates` hold what a deletion may have freed, recorded in the
 *   transaction that removed the rows naming it, until a decision with no recovery hold open judges it.
 * - `recovery_holds` records each hold a recovery export takes; at most one is open.
 * - `restore_reference_guard` never holds a row: an additive restore inserts into it to abort a batch whose rows would
 *   name a blob this Deployment does not register.
 * - Two triggers fence writers that predate this step, from the moment it commits: a `blobs` row cannot be inserted
 *   without a generation, and a row with a generation cannot be deleted unless its exact stored object is journaled.
 *   They do not protect objects under a pre-step `<project>/<key>` name from a deleter that predates the step, and they
 *   establish nothing about when such a writer stops running.
 */
const V42_STATEMENTS: readonly string[] = [
  `ALTER TABLE blobs ADD COLUMN generation TEXT CHECK (generation IS NULL OR (length(generation) = 36 AND generation NOT GLOB '*[^0-9a-f-]*'))`,
  `CREATE TABLE IF NOT EXISTS object_releases (
     physical   TEXT PRIMARY KEY,
     kind       TEXT NOT NULL CHECK (kind IN ('blob', 'upload', 'backup')),
     created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_object_releases_created ON object_releases (created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_blob_reservations_expiry ON blob_reservations (expires_at)`,
  `CREATE TABLE IF NOT EXISTS blob_release_candidates (
     project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     key        TEXT NOT NULL,
     created_at INTEGER NOT NULL,
     PRIMARY KEY (project_id, key))`,
  `CREATE TABLE IF NOT EXISTS backup_release_candidates (
     id         TEXT PRIMARY KEY,
     created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS recovery_holds (
     token          TEXT PRIMARY KEY,
     acquired_at    INTEGER NOT NULL,
     released_at    INTEGER,
     release_reason TEXT)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_recovery_holds_open ON recovery_holds ((released_at IS NULL)) WHERE released_at IS NULL`,
  `CREATE TABLE IF NOT EXISTS restore_reference_guard (missing TEXT NOT NULL CHECK (missing IS NULL))`,
  `CREATE TRIGGER IF NOT EXISTS blobs_require_generation BEFORE INSERT ON blobs WHEN NEW.generation IS NULL
     BEGIN SELECT RAISE(ABORT, 'blob rows register a generation'); END`,
  `CREATE TRIGGER IF NOT EXISTS blobs_release_through_journal BEFORE DELETE ON blobs
     WHEN OLD.generation IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM object_releases r WHERE r.physical = ${blobObjectKeySql('OLD.project_id', 'OLD.key', 'OLD.generation')})
     BEGIN SELECT RAISE(ABORT, 'blob rows leave through the release journal'); END`,
];

/** The indexes this step creates that a Deployment-wide read seeks by, and the read each serves. */
const V42_DEPLOYMENT_INDEXES: readonly DeploymentIndex[] = [
  { index: 'idx_blob_reservations_expiry', read: 'the object-release drain consumes expired upload authorities across the Deployment, oldest expiry first' },
  { index: 'idx_recovery_holds_open', read: 'at most one recovery hold was open in a Deployment, before step 43 gave a hold its holder' },
];

/**
 * Schema step 44 — what a worker last reported about itself.
 *
 * One row per claiming credential, written by the claim and by the lease
 * renewal through one owner: the harnesses the worker reports, whether it
 * reports each logged in, the capabilities it names, the outcome its last claim
 * answered, and the time of that contact. No token, no credential environment
 * and no request body beyond those parsed fields.
 *
 * `offers` and `capabilities` are null while no report is held: a renewal
 * refreshes contact without supplying one, and a reader answers unknown.
 *
 * `credential_id` is what a lease names, so a busy worker joins its runs
 * directly. A credential is not a machine: a rotation takes a new row, and no
 * two credentials are merged into one worker.
 */
const V44_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS worker_contacts (
     credential_id TEXT PRIMARY KEY REFERENCES member_credentials(id),
     machine_id    TEXT,
     offers        TEXT,
     capabilities  TEXT,
     last_reason   TEXT,
     last_seen_at  INTEGER NOT NULL,
     updated_at    INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_worker_contacts_seen ON worker_contacts (last_seen_at)`,
];

/** The indexes this step creates that a Deployment-wide read seeks by, and the read each serves. */
const V44_DEPLOYMENT_INDEXES: readonly DeploymentIndex[] = [
  { index: 'idx_worker_contacts_seen', read: 'the worker-contact sweep forgets Deployment-wide observations by age, and a worker names no Project' },
];

/** What a step declares beside its statements. */
type StepDeclarations = Pick<SchemaStep, 'retires' | 'reaches' | 'deploymentIndexes'>;

function withStamp(version: number, statements: readonly string[], declared: StepDeclarations = {}): SchemaStep {
  const stamped = [...statements, `INSERT OR REPLACE INTO schema_meta (key, value) VALUES ('version', '${version}')`];
  return {
    version,
    statements: stamped,
    ...(declared.retires === undefined ? {} : { retires: declared.retires }),
    ...(declared.reaches === undefined ? {} : { reaches: declared.reaches }),
    ...(declared.deploymentIndexes === undefined ? {} : { deploymentIndexes: declared.deploymentIndexes }),
  };
}

/** A declared step, stamped with its version and keeping its declarations. */
function stamp(step: SchemaStep): SchemaStep {
  return withStamp(step.version, step.statements, step);
}

/**
 * Schema step 43 — operator recovery holds.
 *
 * A hold names the holder that opened it: `producer` for a hosted export's, `operator` for a full operator backup's,
 * which protects every object its snapshot names for as long as the copy runs. At most one hold of each holder is
 * open, so an operator backup never blocks an automatic export; deletion defers while any hold is open.
 *
 * `released_by` names the holder that released a hold, and the triggers make an operator hold's transitions total:
 * - an operator hold is inserted open;
 * - the one change it accepts is its own operator release, to a completion or an abandonment, leaving its token,
 *   acquisition and holder alone;
 * - a released operator hold accepts no further change;
 * - a producer hold never becomes an operator hold and never carries an operator release.
 *
 * Every comparison is `IS`, so a missing or null reason is refused rather than passing through an untested predicate.
 * A release statement that sets `released_at` and `release_reason` without `released_by` — what a writer from before
 * this step sends — changes nothing the trigger accepts on an operator hold, so it aborts and the hold stays open.
 * Such a writer still defers its own deletions, which is what an open hold asks of it.
 */
const V43_STATEMENTS: readonly string[] = [
  `ALTER TABLE recovery_holds ADD COLUMN holder TEXT NOT NULL DEFAULT 'producer' CHECK (holder IN ('producer', 'operator'))`,
  `ALTER TABLE recovery_holds ADD COLUMN released_by TEXT CHECK (released_by IS NULL OR released_by IN ('producer', 'operator'))`,
  `DROP INDEX IF EXISTS idx_recovery_holds_open`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_recovery_holds_open_holder ON recovery_holds (holder) WHERE released_at IS NULL`,
  `CREATE TRIGGER IF NOT EXISTS recovery_holds_operator_inserted_open BEFORE INSERT ON recovery_holds
     WHEN NEW.holder IS 'operator' AND (NEW.released_at IS NOT NULL OR NEW.released_by IS NOT NULL OR NEW.release_reason IS NOT NULL)
     BEGIN SELECT RAISE(ABORT, 'an operator recovery hold is inserted open'); END`,
  `CREATE TRIGGER IF NOT EXISTS recovery_holds_released_by_holder BEFORE INSERT ON recovery_holds
     WHEN NEW.released_by IS NOT NULL AND NEW.released_by IS NOT NEW.holder
     BEGIN SELECT RAISE(ABORT, 'a recovery hold is released by its own holder'); END`,
  `CREATE TRIGGER IF NOT EXISTS recovery_holds_operator_transition BEFORE UPDATE ON recovery_holds
     WHEN OLD.holder IS 'operator' AND NOT (
       OLD.released_at IS NULL AND OLD.released_by IS NULL AND OLD.release_reason IS NULL
       AND NEW.released_at IS NOT NULL AND NEW.released_by IS 'operator'
       AND (NEW.release_reason IS 'complete' OR NEW.release_reason IS 'abandoned')
       AND NEW.token IS OLD.token AND NEW.acquired_at IS OLD.acquired_at AND NEW.holder IS OLD.holder)
     BEGIN SELECT RAISE(ABORT, 'an operator recovery hold changes only through its own release'); END`,
  `CREATE TRIGGER IF NOT EXISTS recovery_holds_producer_transition BEFORE UPDATE ON recovery_holds
     WHEN OLD.holder IS 'producer' AND (NEW.holder IS NOT 'producer' OR NEW.released_by IS 'operator')
     BEGIN SELECT RAISE(ABORT, 'a producer recovery hold is never an operator hold'); END`,
];

/** The indexes this step creates that a Deployment-wide read seeks by, and the read each serves. */
const V43_DEPLOYMENT_INDEXES: readonly DeploymentIndex[] = [
  { index: 'idx_recovery_holds_open_holder', read: 'at most one recovery hold of each holder is open in a Deployment: its own export producer\'s, and an operator backup\'s' },
];

/**
 * Schema v45: the instants a session is presented and ordered by, apart from
 * the instants its lifecycle is decided by.
 *
 * An imported session's `started_at`/`ended_at` carry its transcript file's
 * modification time, and admission, reopen and titling decide against them.
 * The instants the parse derives from the conversation are presentation, and
 * live in these two columns, which no projection reads. A session is ordered by
 * `occurred_started_at`, falling through to the raw start and then to the first
 * receipt; `idx_sessions_occurred` indexes that expression, and the reads that
 * order by it spell it the same way.
 */
const V45_STATEMENTS: readonly string[] = [
  `ALTER TABLE sessions ADD COLUMN occurred_started_at INTEGER`,
  `ALTER TABLE sessions ADD COLUMN occurred_ended_at INTEGER`,
  `DROP INDEX IF EXISTS idx_sessions_occurred`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_occurred ON sessions (project_id, ${occurredAt()}, session_id)`,
  // Search sources expose the presented session date and state.
  `DROP VIEW IF EXISTS embedding_sources`,
  embeddingSourcesView(SOURCES_WITH_PRESENTED_SESSION_DATE),
  // A changed presented date or state invalidates that vector's filter metadata.
  `CREATE TRIGGER IF NOT EXISTS sessions_embedding_occurred AFTER UPDATE OF occurred_started_at, occurred_ended_at ON sessions
     WHEN new.occurred_started_at IS NOT old.occurred_started_at OR new.occurred_ended_at IS NOT old.occurred_ended_at BEGIN
    INSERT INTO embedding_versions(project_id, type, record_id, revision) VALUES(new.project_id, 'session', new.session_id, lower(hex(randomblob(16))))
    ON CONFLICT(project_id, type, record_id) DO UPDATE SET revision = excluded.revision; END`,
];

/**
 * Schema v46: one Project's release provenance configuration and the outcome
 * of its latest check.
 *
 * The eight per-repository `release_provenance.*` leaves live here, keyed on
 * the Project, with the sealed reference to a credential whose one purpose is
 * reading release tags and pull requests. The latest check is recorded beside
 * them — when it started and finished, what it concluded and why it stopped —
 * so a failed check is visible next to the states it left untouched. The
 * running check holds `check_run_id` until `check_lease_until`; its writes
 * land only while it holds the run id under the revision it read.
 */
const V46_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS project_release_provenance (
     project_id         TEXT NOT NULL PRIMARY KEY CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     revision           TEXT NOT NULL,
     enabled            INTEGER NOT NULL CHECK (enabled IN (0, 1)),
     github_repo        TEXT,
     production_refs    TEXT NOT NULL,
     integration_refs   TEXT NOT NULL,
     package_map        TEXT NOT NULL,
     include_unknown    INTEGER NOT NULL CHECK (include_unknown IN (0, 1)),
     max_lookups        INTEGER NOT NULL,
     secret_slot        TEXT,
     updated_at         INTEGER NOT NULL,
     updated_by         TEXT NOT NULL,
     check_requested_at INTEGER,
     check_run_id       TEXT,
     check_lease_until  INTEGER,
     check_started_at   INTEGER,
     check_finished_at  INTEGER,
     check_status       TEXT,
     check_failure      TEXT,
     check_counts       TEXT,
     check_lookups      INTEGER,
     check_fingerprint  TEXT,
     last_complete_at   INTEGER)`,
];

/**
 * Schema v47: how many automatic titling attempts workers took on a session.
 *
 * An attempt is one logical `claim`-mode `title-summary` run, counted at its
 * first worker claim. `agent_runs.attempt_counted` marks the run once counted,
 * so a lease that lapses and is claimed again adds nothing, and a successor
 * the platform ran in place of a counted run carries the mark without adding
 * to the count. The titling claim refuses a session at `TITLING_MAX_ATTEMPTS`;
 * an owner's ask is neither counted nor bounded. `idx_sessions_untitled_ended`
 * is the titling convergence's ordered path over the ended, untitled sessions.
 */
const V47_STATEMENTS: readonly string[] = [
  `ALTER TABLE sessions ADD COLUMN titling_attempts INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE agent_runs ADD COLUMN attempt_counted INTEGER`,
  `CREATE TRIGGER IF NOT EXISTS agent_runs_title_attempt AFTER UPDATE OF status ON agent_runs
     WHEN old.status = 'queued' AND new.status = 'running' AND new.attempt_counted IS NULL AND new.task = '${TITLING_TASK}'
       AND json_valid(new.run_context) AND json_extract(new.run_context, '$.mode') = 'claim' BEGIN
    UPDATE sessions SET titling_attempts = titling_attempts + 1
     WHERE project_id = new.project_id AND session_id = json_extract(new.run_context, '$.session_id')
       AND NOT EXISTS (SELECT 1 FROM agent_runs p WHERE p.project_id = new.project_id
         AND p.id = json_extract(new.run_context, '$.replaces') AND p.attempt_counted = 1);
    UPDATE agent_runs SET attempt_counted = 1 WHERE project_id = new.project_id AND id = new.id; END`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_untitled_ended ON sessions (ended_at) WHERE ended_at IS NOT NULL AND title IS NULL`,
];

/** The columns of `member_credentials`, in declared order; step 48 copies them by name, never by position. */
const CREDENTIAL_COLUMNS = 'id, member_id, token_hash, machine_id, runtime_label, runtime_kind, issued_at, expires_at, revoked_at, lineage_root, lineage_started_at, predecessor_id, first_used_at, bytes_written, revoked_by';

/** The body of `member_credentials` from step 48 on: the step-5 table with the byte-ceiling CHECK gone. */
const CREDENTIALS_V48_BODY = `(
     id                 TEXT PRIMARY KEY,
     member_id          TEXT NOT NULL REFERENCES members(id),
     token_hash         TEXT NOT NULL,
     machine_id         TEXT,
     runtime_label      TEXT,
     runtime_kind       TEXT,
     issued_at          INTEGER NOT NULL,
     expires_at         INTEGER NOT NULL,
     revoked_at         INTEGER,
     lineage_root       TEXT NOT NULL,
     lineage_started_at INTEGER NOT NULL,
     predecessor_id     TEXT,
     first_used_at      INTEGER,
     bytes_written      INTEGER NOT NULL DEFAULT 0,
     revoked_by         TEXT)`;

/**
 * Schema v48: capture is never refused for volume (#1416). `member_credentials`
 * loses the `member_tokens_quota` CHECK, the lifetime byte ceiling every capture
 * admission once compared `bytes_written` against; the column stays, a
 * reporting counter charged per stored byte and carried to a rotated successor.
 *
 * SQLite cannot drop a CHECK, so the table is rebuilt, preserving every row.
 * The order is the one foreign keys allow: `agent_runs.dispatched_by`,
 * `agent_runs.leased_by` and `worker_contacts.credential_id` reference the table,
 * so dropping it counts each referencing row as a deferred violation, and only
 * inserting the parent rows back clears the count — a rename never does. So the
 * rows go to a holding table, the table is dropped and created again under its
 * own name with its own indexes, and the rows come back. The step runs in one
 * transaction on both targets, with the foreign keys deferred to its commit.
 * A guard fails the step unless every row came back.
 *
 * Re-running the step is its recovery, from any state a run interrupted outside
 * a transaction could leave: the holding table is kept when it exists and
 * refreshed from whatever credential table stands, so its rows are never
 * dropped before they are back in `member_credentials`, and a credential table
 * a torn run dropped is created again empty before it is read.
 *
 * Its cost is the credential table's own rows plus one probe of each
 * referencing index per row; no other table is rewritten.
 */
const V48_STATEMENTS: readonly string[] = [
  `PRAGMA defer_foreign_keys = ON`,
  `CREATE TABLE IF NOT EXISTS member_credentials ${CREDENTIALS_V48_BODY}`,
  `CREATE TABLE IF NOT EXISTS _v48_credential_rows ${CREDENTIALS_V48_BODY}`,
  `INSERT OR REPLACE INTO _v48_credential_rows (${CREDENTIAL_COLUMNS}) SELECT ${CREDENTIAL_COLUMNS} FROM member_credentials`,
  `DROP TABLE member_credentials`,
  `CREATE TABLE IF NOT EXISTS member_credentials ${CREDENTIALS_V48_BODY}`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_member_credentials_hash ON member_credentials (token_hash)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_member_credentials_live_successor
     ON member_credentials (predecessor_id) WHERE revoked_at IS NULL`,
  `CREATE INDEX IF NOT EXISTS idx_member_credentials_lineage ON member_credentials (lineage_root)`,
  `CREATE INDEX IF NOT EXISTS idx_member_credentials_started ON member_credentials (lineage_started_at, id)`,
  `CREATE INDEX IF NOT EXISTS idx_member_credentials_member ON member_credentials (member_id, revoked_at)`,
  `INSERT INTO member_credentials (${CREDENTIAL_COLUMNS}) SELECT ${CREDENTIAL_COLUMNS} FROM _v48_credential_rows`,
  `DROP TABLE IF EXISTS _v48_guard_rows_kept`,
  `CREATE TABLE _v48_guard_rows_kept (ok INTEGER NOT NULL CHECK (ok = 1))`,
  `INSERT INTO _v48_guard_rows_kept (ok)
     SELECT CASE WHEN (SELECT COUNT(*) FROM member_credentials) = (SELECT COUNT(*) FROM _v48_credential_rows) THEN 1 ELSE 0 END`,
  `DROP TABLE _v48_guard_rows_kept`,
  `DROP TABLE _v48_credential_rows`,
];

/** Bounded continuation chunks share the transcript cursor's atomic commit. */
const V70_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_transcripts_parser_version ON transcripts (parser_version, project_id, transcript_id)`,
  `CREATE INDEX IF NOT EXISTS idx_transcripts_terminal ON transcripts (imported_at, last_received_at, project_id, transcript_id)
     WHERE parsed_offset = size AND json_extract(parser_context, '$.mycoParserUnfinished') = 1`,
  `CREATE TABLE IF NOT EXISTS transcript_parser_state_chunks (
     project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     transcript_id TEXT NOT NULL,
     cursor_offset INTEGER NOT NULL CHECK (cursor_offset >= 0),
     chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
     chunk_count INTEGER NOT NULL CHECK (chunk_count > chunk_index),
     payload TEXT NOT NULL CHECK (length(CAST(payload AS BLOB)) <= ${MAX_PAYLOAD_BYTES}),
     PRIMARY KEY (project_id, transcript_id, chunk_index),
     FOREIGN KEY (project_id, transcript_id) REFERENCES transcripts(project_id, transcript_id) ON DELETE CASCADE)`,
  `CREATE TRIGGER IF NOT EXISTS clear_inline_parser_chunks AFTER UPDATE OF parser_context ON transcripts
     WHEN COALESCE(json_extract(NEW.parser_context, '$.mycoParserState.chunked'), 0) <> 1 BEGIN
       DELETE FROM transcript_parser_state_chunks WHERE project_id = NEW.project_id AND transcript_id = NEW.transcript_id;
     END`,
];

/** The indexes this step creates that a Deployment-wide read seeks by, and the read each serves. */
const V70_DEPLOYMENT_INDEXES: readonly DeploymentIndex[] = [
  { index: 'idx_transcripts_parser_version', read: 'the bounded parser upgrade sweep walks older versions across the Deployment' },
  { index: 'idx_transcripts_terminal', read: 'terminal transcript outcomes are ordered across the Deployment by lane and receipt' },
];

/** Machine settings revisions and the values a member last reported caching. */
const V69_STATEMENTS: readonly string[] = [
  `ALTER TABLE machine_claims ADD COLUMN settings_revision INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE machine_claims ADD COLUMN settings_cached_revision TEXT`,
  `ALTER TABLE machine_claims ADD COLUMN settings_cached_values TEXT`,
  `ALTER TABLE machine_claims ADD COLUMN settings_report_order INTEGER NOT NULL DEFAULT -1`,
  `ALTER TABLE machine_claims ADD COLUMN settings_contract_supported INTEGER NOT NULL DEFAULT 0`,
  `CREATE TABLE IF NOT EXISTS machine_settings_snapshots (
     machine_id TEXT NOT NULL REFERENCES machine_claims(machine_id) ON DELETE CASCADE,
     revision TEXT NOT NULL,
     leaves TEXT NOT NULL,
     sent_order INTEGER NOT NULL,
     PRIMARY KEY (machine_id, revision))`,
  `CREATE TRIGGER IF NOT EXISTS machine_settings_insert_revision AFTER INSERT ON machine_settings BEGIN
     UPDATE machine_claims SET settings_revision = settings_revision + 1 WHERE machine_id = NEW.machine_id; END`,
  `CREATE TRIGGER IF NOT EXISTS machine_settings_update_revision AFTER UPDATE ON machine_settings BEGIN
     UPDATE machine_claims SET settings_revision = settings_revision + 1 WHERE machine_id = NEW.machine_id; END`,
  `CREATE TRIGGER IF NOT EXISTS machine_settings_delete_revision AFTER DELETE ON machine_settings BEGIN
     UPDATE machine_claims SET settings_revision = settings_revision + 1 WHERE machine_id = OLD.machine_id; END`,
];

/** Historical raw ownership is fixed at the logical reference, independently of physical deduplication. */
const RAW_SOURCES = [
  { table: 'blobs', kind: 'blob', id: 'key', ref: 'token_id', owner: (a: string) => rawCredentialOwner(`${a}.token_id`), machine: (a: string) => `(SELECT machine_id FROM member_credentials WHERE id = ${a}.token_id)` },
  { table: 'transcripts', kind: 'transcript', id: 'transcript_id', ref: null, owner: rawTranscriptOwner, machine: (a: string) => `${a}.machine_id` },
] as const;

/** Raw reference snapshots retain unknown provenance and cannot be reassigned or reclassified. */
const V71_STATEMENTS: readonly string[] = [
  ...['prompt_batches', 'responses', 'plans'].flatMap((table) => ['ai', 'au'].flatMap((operation) => [
    `DROP TRIGGER IF EXISTS ${table}_search_blob_${operation}`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_search_blob_${operation} AFTER ${operation === 'ai' ? 'INSERT' : 'UPDATE OF project_id, blob_key'} ON ${table}
       WHEN new.blob_key IS NOT NULL BEGIN
       INSERT INTO search_blob_queue(project_id, blob_key) VALUES(new.project_id, new.blob_key)
       ON CONFLICT(project_id, blob_key) DO NOTHING; END`,
  ])),
  `CREATE TABLE IF NOT EXISTS deployment_ownership (
     id INTEGER PRIMARY KEY CHECK (id = 1), member_id TEXT REFERENCES members(id), revision INTEGER NOT NULL DEFAULT 0)`,
  `INSERT INTO deployment_ownership (id) VALUES (1) ON CONFLICT DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS deployment_ownership_audit (
     revision INTEGER PRIMARY KEY, member_id TEXT NOT NULL REFERENCES members(id), actor_id TEXT NOT NULL REFERENCES members(id), created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS raw_provenance_state (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL DEFAULT 0)`,
  `INSERT INTO raw_provenance_state (id) VALUES (1) ON CONFLICT DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS raw_provenance_backfill (
     id INTEGER PRIMARY KEY CHECK (id = 1), source INTEGER NOT NULL DEFAULT 0, cursor_project TEXT NOT NULL DEFAULT '',
     cursor_id TEXT NOT NULL DEFAULT '', complete INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)`,
  `INSERT INTO raw_provenance_backfill (id, complete) SELECT 1, CASE WHEN EXISTS (SELECT 1 FROM blobs) OR EXISTS (SELECT 1 FROM transcripts) OR EXISTS (SELECT 1 FROM events) THEN 0 ELSE 1 END ON CONFLICT DO NOTHING`,
  `CREATE TABLE IF NOT EXISTS raw_claims (
     id TEXT PRIMARY KEY, owner_member_id TEXT NOT NULL REFERENCES members(id), cutoff_revision INTEGER NOT NULL UNIQUE,
     created_at INTEGER NOT NULL, preview TEXT NOT NULL, min_revision INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS raw_restore_revisions (
     artifact_hash TEXT PRIMARY KEY, revision_offset INTEGER NOT NULL, source_revision INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS raw_credentials (
     token_id TEXT PRIMARY KEY, owner_member_id TEXT REFERENCES members(id),
     provenance TEXT NOT NULL CHECK (provenance IN ('recorded','missing','ambiguous')))`,
  `ALTER TABLE events ADD COLUMN raw_revision INTEGER`,
  `CREATE TRIGGER IF NOT EXISTS events_raw_credential AFTER INSERT ON events WHEN NEW.raw_revision IS NULL BEGIN
     INSERT INTO raw_credentials (token_id, owner_member_id, provenance)
       VALUES (NEW.token_id, ${rawCredentialOwner('NEW.token_id')}, ${rawCredentialProvenance('NEW.token_id')}) ON CONFLICT DO NOTHING;
     UPDATE raw_provenance_state SET revision = revision + 1 WHERE id = 1;
     UPDATE events SET raw_revision = (SELECT revision FROM raw_provenance_state WHERE id = 1)
       WHERE project_id = NEW.project_id AND event_id = NEW.event_id; END`,
  `CREATE TRIGGER IF NOT EXISTS events_raw_revision_delete AFTER DELETE ON events BEGIN
     UPDATE raw_provenance_state SET revision = revision + 1 WHERE id = 1; END`,
  `CREATE TRIGGER IF NOT EXISTS events_raw_identity_immutable BEFORE UPDATE OF project_id,event_id,token_id,raw_revision ON events
     WHEN OLD.raw_revision IS NOT NULL BEGIN SELECT RAISE(ABORT, 'raw event reference is immutable'); END`,
  `CREATE TABLE IF NOT EXISTS raw_resources (
     project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     kind TEXT NOT NULL CHECK (kind IN ('blob', 'event', 'transcript')),
     resource_id TEXT NOT NULL,
     reference_id TEXT NOT NULL,
     owner_member_id TEXT REFERENCES members(id),
     claim_member_id TEXT REFERENCES members(id),
     machine_id TEXT,
     token_id TEXT,
     classification TEXT NOT NULL DEFAULT 'raw' CHECK (classification = 'raw'),
     provenance TEXT NOT NULL DEFAULT 'recorded' CHECK (provenance IN ('recorded','missing','ambiguous')),
     revision INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (project_id, kind, resource_id, reference_id))`,
  `CREATE INDEX IF NOT EXISTS idx_raw_resources_identity ON raw_resources (project_id, kind, resource_id, owner_member_id, provenance, revision)`,
  `CREATE INDEX IF NOT EXISTS idx_raw_resources_owner ON raw_resources (project_id, owner_member_id, kind, resource_id)`,
  ...RAW_SOURCES.flatMap((source) => {
    const reference = (a: string): string => source.ref === null ? "''" : `${a}.${source.ref}`;
    const provenance = (a: string): string => source.kind === 'blob' ? rawCredentialProvenance(`${a}.token_id`) : rawTranscriptProvenance(a);
    const values = (a: string): string => `${a}.project_id, '${source.kind}', ${a}.${source.id}, ${reference(a)}, ${source.owner(a)}, ${source.machine(a)}, ${a}.token_id, ${provenance(a)}, (SELECT revision + 1 FROM raw_provenance_state WHERE id = 1), ${source.kind === 'transcript' ? rawTranscriptClaimMember(a) : 'NULL'}`;
    return [
      `CREATE TRIGGER IF NOT EXISTS ${source.table}_raw_reference AFTER INSERT ON ${source.table} BEGIN
         INSERT INTO raw_resources (project_id, kind, resource_id, reference_id, owner_member_id, machine_id, token_id, provenance, revision, claim_member_id)
           SELECT ${values('NEW')} ${source.kind === 'transcript' ? 'WHERE NEW.segment_count = (SELECT COUNT(*) FROM transcript_segments ts WHERE ts.project_id = NEW.project_id AND ts.transcript_id = NEW.transcript_id)' : ''} ON CONFLICT DO NOTHING; END`,
      `CREATE TRIGGER IF NOT EXISTS ${source.table}_raw_reference_delete AFTER DELETE ON ${source.table} BEGIN
         DELETE FROM raw_resources WHERE project_id = OLD.project_id AND kind = '${source.kind}' AND resource_id = OLD.${source.id}; END`,
    ];
  }),
  `CREATE TRIGGER IF NOT EXISTS transcript_segments_raw_reference AFTER INSERT ON transcript_segments BEGIN
     INSERT INTO raw_resources (project_id, kind, resource_id, reference_id, owner_member_id, machine_id, token_id, provenance, revision, claim_member_id)
       SELECT t.project_id, 'transcript', t.transcript_id, '', ${rawTranscriptOwner('t')}, t.machine_id, t.token_id, ${rawTranscriptProvenance('t')},
         (SELECT revision + 1 FROM raw_provenance_state WHERE id = 1), ${rawTranscriptClaimMember('t')}
         FROM transcripts t WHERE t.project_id = NEW.project_id AND t.transcript_id = NEW.transcript_id
           AND t.segment_count = (SELECT COUNT(*) FROM transcript_segments ts WHERE ts.project_id = t.project_id AND ts.transcript_id = t.transcript_id)
       ON CONFLICT DO NOTHING; END`,
  ...['INSERT','DELETE'].map((operation) => `CREATE TRIGGER IF NOT EXISTS raw_resources_revision_${operation.toLowerCase()} AFTER ${operation} ON raw_resources BEGIN
     UPDATE raw_provenance_state SET revision = revision + 1 WHERE id = 1; END`),
  ...['INSERT','UPDATE','DELETE'].map((operation) => `CREATE TRIGGER IF NOT EXISTS transcript_segments_revision_${operation.toLowerCase()} AFTER ${operation} ON transcript_segments BEGIN
     UPDATE raw_provenance_state SET revision = revision + 1 WHERE id = 1; END`),
  `CREATE TRIGGER IF NOT EXISTS raw_claim_revision AFTER INSERT ON raw_claims BEGIN
     UPDATE raw_provenance_state SET revision = revision + 1 WHERE id = 1; END`,
  ...['raw_credentials','raw_claims','deployment_ownership_audit'].map((table) => `CREATE TRIGGER IF NOT EXISTS ${table}_immutable BEFORE UPDATE ON ${table} BEGIN
     SELECT RAISE(ABORT, 'raw provenance audit is immutable'); END`),
  `CREATE TABLE IF NOT EXISTS processed_resources (
     project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     kind TEXT NOT NULL CHECK (kind IN ('prompt', 'response', 'plan', 'tool-input', 'tool-output', 'attachment')),
     resource_id TEXT NOT NULL,
     blob_key TEXT NOT NULL,
     source_token_id TEXT NOT NULL,
     event_id TEXT NOT NULL,
     classification TEXT NOT NULL DEFAULT 'processed' CHECK (classification = 'processed'),
     PRIMARY KEY (project_id, kind, resource_id, blob_key))`,
  ...Object.entries(PROCESSED_FIELDS).flatMap(([kind, field]) => {
    const insert = (alias: string): string => `INSERT INTO processed_resources (project_id, kind, resource_id, blob_key, source_token_id, event_id)
      SELECT ${alias}.project_id, '${kind}', ${alias}.${field.id}, ${alias}.${field.blob}, ${alias}.token_id, ${alias}.event_id
        ${alias === 's' ? `FROM ${field.table} s` : ''}
        WHERE ${alias}.${field.blob} IS NOT NULL AND ${processedReferenceSql(alias, field)} ON CONFLICT DO NOTHING`;
    return [
      ...['INSERT', 'UPDATE'].map((operation) => `CREATE TRIGGER IF NOT EXISTS ${kind.replace('-', '_')}_processed_reference_${operation.toLowerCase()}
        AFTER ${operation} ON ${field.table} BEGIN ${insert('NEW')}; END`),
      `CREATE TRIGGER IF NOT EXISTS ${kind.replace('-', '_')}_processed_reference_delete AFTER DELETE ON ${field.table} BEGIN
        DELETE FROM processed_resources WHERE project_id = OLD.project_id AND kind = '${kind}' AND resource_id = OLD.${field.id}; END`,
    ];
  }),
  `DROP VIEW IF EXISTS embedding_sources`,
  embeddingSourcesView(PROVEN_EMBEDDING_SOURCES),
  `CREATE TRIGGER IF NOT EXISTS processed_resources_immutable BEFORE UPDATE ON processed_resources BEGIN
     SELECT RAISE(ABORT, 'processed reference classification is immutable'); END`,
  `CREATE TRIGGER IF NOT EXISTS raw_resources_immutable BEFORE UPDATE ON raw_resources BEGIN
     SELECT RAISE(ABORT, 'raw reference ownership and classification are immutable'); END`,
];

/** Machine claim paging and credential aggregation seek one machine's rows. */
const V72_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_machine_claims_claimed ON machine_claims (claimed_at DESC, machine_id ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_member_credentials_machine ON member_credentials (machine_id, issued_at DESC, id DESC)`,
];

/** The indexes this step creates that a Deployment-wide read seeks by, and the read each serves. */
const V72_DEPLOYMENT_INDEXES: readonly DeploymentIndex[] = [
  { index: 'idx_machine_claims_claimed', read: 'machine claims are paged across the Deployment by claim time and id' },
  { index: 'idx_member_credentials_machine', read: 'a canonical machine summary seeks its credentials by machine and newest issue time' },
];

/** Administrative recovery commands retain the authority issued at their relational commit. */
const V74_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS recovery_forget_commands (
    id TEXT PRIMARY KEY, actor_id TEXT NOT NULL REFERENCES members(id), created_at INTEGER NOT NULL,
    attempt INTEGER, forgettable_at INTEGER)`,
  `CREATE INDEX IF NOT EXISTS idx_recovery_forget_commands_actor ON recovery_forget_commands(actor_id)`,
];

const inList = (values: readonly string[]): string => values.map((v) => `'${v}'`).join(', ');
const SCOPE_REASONS = inList(PROMPT_SCOPE_REASONS);

/** A random RFC 4122 version-4 id in SQL: what a row written without one, by the copy below or a restored older backup, is given. */
const SQL_UUID4 = `(lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' || substr(lower(hex(randomblob(2))), 2) || '-'
  || substr('89ab', 1 + (abs(random()) % 4), 1) || substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6))))`;

/**
 * What every receipt and answer records of the prompt it names: the prompt whose text selected it (`prompt_id`, or
 * `scope_reason` where the ask named none, never both), how the ask named it (`ask_protocol`), the ask's own instant on
 * the member's clock (`asked_at`), and where the answer reached the agent: `delivered_at`, with the prompt that carried
 * it or why that prompt had no name.
 */
const IDENTITY_COLUMNS = `
     prompt_id              TEXT,
     scope_reason           TEXT CHECK (scope_reason IN (${SCOPE_REASONS})),
     ask_protocol           TEXT NOT NULL DEFAULT 'legacy' CHECK (ask_protocol IN (${inList(ASK_PROTOCOLS)})),
     asked_at               INTEGER,
     delivered_at           INTEGER,
     delivered_prompt_id    TEXT,
     delivered_scope_reason TEXT CHECK (delivered_scope_reason IN (${SCOPE_REASONS})),`;
const IDENTITY_CHECKS = `
     CHECK ((prompt_id IS NULL) = (scope_reason IS NOT NULL)),
     CHECK (CASE WHEN delivered_at IS NULL THEN delivered_prompt_id IS NULL AND delivered_scope_reason IS NULL
                 ELSE (delivered_prompt_id IS NULL) = (delivered_scope_reason IS NOT NULL) END)`;

const RECEIPTS_V89_BODY = `(
     project_id  TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     session_id  TEXT NOT NULL,
     id          TEXT NOT NULL DEFAULT ${SQL_UUID4},${IDENTITY_COLUMNS}
     prompt_hash TEXT NOT NULL,
     spore_ids   TEXT NOT NULL,
     plan_ids    TEXT,
     created_at  INTEGER NOT NULL,
     PRIMARY KEY (project_id, session_id, id),
     UNIQUE (project_id, session_id, prompt_hash),${IDENTITY_CHECKS})`;
const RECEIPT_V17_BODY = `(
     project_id  TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}) REFERENCES projects(project_id),
     session_id  TEXT NOT NULL,
     prompt_id   TEXT NOT NULL,
     prompt_hash TEXT NOT NULL,
     spore_ids   TEXT NOT NULL,
     plan_ids    TEXT,
     created_at  INTEGER NOT NULL,
     PRIMARY KEY (project_id, session_id, prompt_hash))`;
const RECEIPT_COLUMNS = 'project_id, session_id, prompt_id, prompt_hash, spore_ids, plan_ids, created_at';

const ANSWERS_V89_BODY = `(
     project_id    TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),
     session_id    TEXT NOT NULL,
     id            TEXT NOT NULL,${IDENTITY_COLUMNS}
     receipt_id    TEXT,
     outcome       TEXT NOT NULL CHECK (outcome IN ('served', 'empty')),
     context_chars INTEGER NOT NULL CHECK (context_chars >= 0),
     parts         TEXT NOT NULL,
     skipped       TEXT NOT NULL,
     failures      TEXT NOT NULL,
     selection     TEXT NOT NULL,
     created_at    INTEGER NOT NULL,
     PRIMARY KEY (project_id, session_id, id),${IDENTITY_CHECKS})`;
const ANSWER_V84_BODY = `(
     project_id TEXT NOT NULL, session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, id TEXT NOT NULL,
     outcome TEXT NOT NULL, context_chars INTEGER NOT NULL, parts TEXT NOT NULL, skipped TEXT NOT NULL,
     failures TEXT NOT NULL, selection TEXT NOT NULL, created_at INTEGER NOT NULL,
     PRIMARY KEY (project_id, session_id, prompt_id, id))`;
const ANSWER_COLUMNS = 'project_id, session_id, prompt_id, id, outcome, context_chars, parts, skipped, failures, selection, created_at';

/** The schema_meta key the receipt copy records the rows it could not keep under, as a count. */
export const RECEIPT_COLLISIONS_META_KEY = 'v89_receipt_identity_collisions';

/**
 * Schema v89: one prompt identity. Receipts (`spore_injections`) and answers (`prompt_context_answers`) gain the
 * identity columns above, and each keeps a minted text id of its own as its primary key: a receipt's id travels to the
 * member and back on the delivery event. A receipt keeps its once-per-session rule on the prompt's text hash and is
 * once per named prompt (`idx_spore_injections_prompt`); an answer records every ask, retries included, with no
 * uniqueness on either. Every existing row is `legacy` and keeps the prompt id it names.
 *
 * SQLite cannot make a key column nullable in place, so both tables are rebuilt: the rows go to a holding table, the
 * table is dropped and created again under its own name with its indexes, and the rows come back. A receipt that
 * names a prompt another receipt of its session already names cannot be kept under the new rule; the copy keeps the
 * earlier one and records how many it could not keep under `RECEIPT_COLLISIONS_META_KEY`. A guard fails the step
 * unless every answer came back. Re-running the step is its recovery: a holding table is refreshed from whichever
 * table stands, and a table a torn run dropped is created again empty before it is read.
 *
 * `transcripts.parsed_through_at` is the latest dated line a parse has read, on the clock that wrote the transcript.
 * `transcripts.prompt_generation` is the prompt generation of the parser that wrote the checkpoint; a checkpoint
 * that records none is generation 1.
 *
 * An answer names the receipt it carried (`receipt_id`). A session's record of a block (`session_injections`) gains
 * the delivery columns, so the plan nudge's delivery outlives the answer that carried it.
 */
const V89_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS spore_injections ${RECEIPT_V17_BODY}`,
  `CREATE TABLE IF NOT EXISTS _v89_receipt_rows ${RECEIPT_V17_BODY}`,
  `INSERT OR REPLACE INTO _v89_receipt_rows (${RECEIPT_COLUMNS}) SELECT ${RECEIPT_COLUMNS} FROM spore_injections`,
  `DROP TABLE spore_injections`,
  `CREATE TABLE IF NOT EXISTS spore_injections ${RECEIPTS_V89_BODY}`,
  `CREATE INDEX IF NOT EXISTS idx_spore_injections_session ON spore_injections (project_id, session_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_spore_injections_created ON spore_injections (project_id, created_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_spore_injections_prompt ON spore_injections (project_id, session_id, prompt_id) WHERE prompt_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_spore_injections_delivered ON spore_injections (project_id, session_id, delivered_prompt_id) WHERE delivered_prompt_id IS NOT NULL`,
  `INSERT OR IGNORE INTO spore_injections (${RECEIPT_COLUMNS}) SELECT ${RECEIPT_COLUMNS} FROM _v89_receipt_rows ORDER BY created_at, rowid`,
  `INSERT OR REPLACE INTO schema_meta (key, value)
     SELECT '${RECEIPT_COLLISIONS_META_KEY}', CAST((SELECT COUNT(*) FROM _v89_receipt_rows) - (SELECT COUNT(*) FROM spore_injections) AS TEXT)`,
  `DROP TABLE _v89_receipt_rows`,

  `CREATE TABLE IF NOT EXISTS prompt_context_answers ${ANSWER_V84_BODY}`,
  `CREATE TABLE IF NOT EXISTS _v89_answer_rows ${ANSWER_V84_BODY}`,
  `INSERT OR REPLACE INTO _v89_answer_rows (${ANSWER_COLUMNS}) SELECT ${ANSWER_COLUMNS} FROM prompt_context_answers`,
  `DROP TABLE prompt_context_answers`,
  `CREATE TABLE IF NOT EXISTS prompt_context_answers ${ANSWERS_V89_BODY}`,
  `CREATE INDEX IF NOT EXISTS idx_prompt_context_answers_created ON prompt_context_answers (project_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_prompt_context_answers_prompt ON prompt_context_answers (project_id, session_id, prompt_id, created_at)`,
  `CREATE INDEX IF NOT EXISTS idx_prompt_context_answers_receipt ON prompt_context_answers (project_id, session_id, receipt_id)`,
  `INSERT INTO prompt_context_answers (${ANSWER_COLUMNS}) SELECT ${ANSWER_COLUMNS} FROM _v89_answer_rows`,
  `DROP TABLE IF EXISTS _v89_guard_answers_kept`,
  `CREATE TABLE _v89_guard_answers_kept (ok INTEGER NOT NULL CHECK (ok = 1))`,
  `INSERT INTO _v89_guard_answers_kept (ok)
     SELECT CASE WHEN (SELECT COUNT(*) FROM prompt_context_answers) = (SELECT COUNT(*) FROM _v89_answer_rows) THEN 1 ELSE 0 END`,
  `DROP TABLE _v89_guard_answers_kept`,
  `DROP TABLE _v89_answer_rows`,

  `ALTER TABLE transcripts ADD COLUMN parsed_through_at INTEGER`,
  `ALTER TABLE transcripts ADD COLUMN prompt_generation INTEGER`,
  `ALTER TABLE session_injections ADD COLUMN delivered_at INTEGER`,
  `ALTER TABLE session_injections ADD COLUMN delivered_prompt_id TEXT`,
  `ALTER TABLE session_injections ADD COLUMN delivered_scope_reason TEXT CHECK (delivered_scope_reason IN (${SCOPE_REASONS}))`,
];

const capabilityTriggers = ['insert', 'update', 'delete'];

/** Retired capability rows retain their original value and attribution in the capability inventory. */
const CURATION_WHOLE_BASE_STEPS: readonly SchemaStep[] = [{
  version: NEXT_CURATION_WHOLE_BASE,
  statements: [
    'ALTER TABLE spore_curation_cursor ADD COLUMN priority_at INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE spore_curation_cursor ADD COLUMN history_complete INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE spore_curation_cursor ADD COLUMN history_at INTEGER NOT NULL DEFAULT 0',
    "ALTER TABLE spore_curation_cursor ADD COLUMN history_id TEXT NOT NULL DEFAULT ''",
    ...capabilityTriggers.flatMap(operation => {
      const row = operation === 'delete' ? 'OLD' : 'NEW';
      return [
        `DROP TRIGGER IF EXISTS curation_capability_${operation}`,
        `CREATE TRIGGER IF NOT EXISTS curation_capability_${operation} AFTER ${operation.toUpperCase()} ON project_capabilities
          WHEN ${row}.capability='spore_curation' BEGIN ${curationChangeSql(`${row}.project_id`, `${row}.updated_at`)} END`,
      ];
    }),
    'UPDATE spore_curation_cursor SET active=0',
    `INSERT INTO spore_curation_changes(project_id,revision,dirty,pending_at)
      SELECT project_id,1,1,updated_at FROM project_capabilities WHERE capability='spore_curation' AND enabled=1
      ON CONFLICT(project_id) DO UPDATE SET revision=revision+1,dirty=1,pending_at=excluded.pending_at`,
  ],
  retires: retiring('trigger', capabilityTriggers.map(operation => `curation_capability_${operation}`),
    'Only the curation capability admits discovery; older-spore admission is retired.'),
  reaches: [
    ...changing(['spore_curation_cursor'], 'Each discovery pass visits changed spores before walking the rest of the active knowledge.'),
    ...changing(['spore_curation_changes'], 'Enabled Projects resume discovery over their whole active knowledge.'),
    ...reaching(['project_capabilities'], 'Curation admission changes restart discovery; retired capability rows retain their stored attribution.'),
  ],
}];

/** Ordered schema steps; each step's last statement stamps its version. A database at version n receives steps n+1 and later. Step 2 opens with two guard tables, ahead of every ADD COLUMN so a repaired database re-applies the step whole: one CHECK fails when an existing project id is out of grammar, the other when a session has no machine identity and the token that minted it has none to backfill from. The step aborts on the guard's insert and the applier records nothing. Identity binding reads `machine_id`, so a session that kept a NULL refuses every later write to itself; BREAK-GLASS.md carries the repair. */

export const SCHEMA_STEPS: readonly SchemaStep[] = [
  withStamp(1, V1_STATEMENTS),
  withStamp(2, V2_STATEMENTS),
  withStamp(3, V3_STATEMENTS),
  withStamp(4, V4_STATEMENTS),
  withStamp(5, V5_STATEMENTS, { deploymentIndexes: V5_DEPLOYMENT_INDEXES }),
  withStamp(6, V6_STATEMENTS),
  withStamp(7, V7_STATEMENTS, { deploymentIndexes: V7_DEPLOYMENT_INDEXES }),
  withStamp(8, V8_STATEMENTS),
  withStamp(9, V9_STATEMENTS, { deploymentIndexes: V9_DEPLOYMENT_INDEXES }),
  withStamp(10, V10_STATEMENTS),
  withStamp(11, V11_STATEMENTS),
  withStamp(12, V12_STATEMENTS),
  withStamp(13, V13_STATEMENTS),
  withStamp(14, V14_STATEMENTS),
  withStamp(15, V15_STATEMENTS),
  withStamp(16, V16_STATEMENTS),
  withStamp(17, V17_STATEMENTS),
  withStamp(18, V18_STATEMENTS),
  withStamp(19, V19_STATEMENTS, { deploymentIndexes: V19_DEPLOYMENT_INDEXES }),
  withStamp(20, V20_STATEMENTS),
  withStamp(21, V21_STATEMENTS),
  withStamp(22, V22_STATEMENTS),
  withStamp(23, V23_STATEMENTS),
  withStamp(24, V24_STATEMENTS),
  withStamp(25, V25_STATEMENTS, { deploymentIndexes: V25_DEPLOYMENT_INDEXES }),
  withStamp(26, V26_STATEMENTS),
  withStamp(27, V27_STATEMENTS),
  withStamp(28, V28_STATEMENTS),
  withStamp(29, V29_STATEMENTS),
  withStamp(30, V30_STATEMENTS),
  withStamp(31, V31_STATEMENTS),
  withStamp(32, V32_STATEMENTS, { deploymentIndexes: V32_DEPLOYMENT_INDEXES }),
  withStamp(33, V33_STATEMENTS, { deploymentIndexes: V33_DEPLOYMENT_INDEXES }),
  withStamp(34, V34_STATEMENTS),
  withStamp(35, V35_STATEMENTS),
  withStamp(36, V36_STATEMENTS),
  withStamp(37, V37_STATEMENTS),
  withStamp(38, V38_STATEMENTS),
  withStamp(39, V39_STATEMENTS),
  withStamp(40, V40_STATEMENTS),
  withStamp(41, V41_STATEMENTS),
  withStamp(42, V42_STATEMENTS, { deploymentIndexes: V42_DEPLOYMENT_INDEXES }),
  withStamp(43, V43_STATEMENTS, { deploymentIndexes: V43_DEPLOYMENT_INDEXES }),
  withStamp(44, V44_STATEMENTS, { deploymentIndexes: V44_DEPLOYMENT_INDEXES }),
  withStamp(45, V45_STATEMENTS),
  withStamp(46, V46_STATEMENTS),
  withStamp(47, V47_STATEMENTS),
  withStamp(48, V48_STATEMENTS),
  withStamp(49, V49_STATEMENTS),
  withStamp(50, V50_STATEMENTS),
  withStamp(51, V51_STATEMENTS),
  withStamp(52, V52_STATEMENTS),
  withStamp(53, V53_STATEMENTS),
  withStamp(54, V54_STATEMENTS),
  withStamp(55, V55_STATEMENTS),
  withStamp(56, V56_STATEMENTS),
  withStamp(57, V57_STATEMENTS, { deploymentIndexes: V57_DEPLOYMENT_INDEXES }),
  withStamp(58, V58_STATEMENTS),
  withStamp(59, V59_STATEMENTS, { deploymentIndexes: V59_DEPLOYMENT_INDEXES }),
  withStamp(60, V60_STATEMENTS, { deploymentIndexes: V60_DEPLOYMENT_INDEXES }),
  withStamp(61, V61_STATEMENTS),
  withStamp(62, V62_STATEMENTS),
  withStamp(63, V63_STATEMENTS),
  withStamp(64, V64_STATEMENTS),
  withStamp(65, V65_STATEMENTS, { deploymentIndexes: V65_DEPLOYMENT_INDEXES }),
  withStamp(66, V66_STATEMENTS),
  withStamp(67, V67_STATEMENTS, { deploymentIndexes: V67_DEPLOYMENT_INDEXES }),
  withStamp(68, V68_STATEMENTS),
  withStamp(69, V69_STATEMENTS),
  withStamp(70, V70_STATEMENTS, { deploymentIndexes: V70_DEPLOYMENT_INDEXES }),
  withStamp(71, V71_STATEMENTS.map((statement) => statement.replace(/[ \t]+$/gm, ''))),
  withStamp(72, V72_STATEMENTS, { deploymentIndexes: V72_DEPLOYMENT_INDEXES }),
  withStamp(73, V73_STATEMENTS),
  withStamp(74, V74_STATEMENTS),
  withStamp(75, V75_STATEMENTS, { deploymentIndexes: V75_DEPLOYMENT_INDEXES }),
  withStamp(76, V76_STATEMENTS),
  withStamp(77, V77_STATEMENTS, { deploymentIndexes: V77_DEPLOYMENT_INDEXES }),
  withStamp(78, V78_STATEMENTS),
  withStamp(79, V79_STATEMENTS, { deploymentIndexes: V79_DEPLOYMENT_INDEXES }),
  withStamp(80, V80_STATEMENTS),
  withStamp(81, V81_STATEMENTS, { deploymentIndexes: V81_DEPLOYMENT_INDEXES }),
  withStamp(82, V82_STATEMENTS, { deploymentIndexes: V82_DEPLOYMENT_INDEXES }),
  withStamp(83, V83_STATEMENTS, { deploymentIndexes: V83_DEPLOYMENT_INDEXES }),
  withStamp(84, V84_STATEMENTS),
  withStamp(85, V85_STATEMENTS),
  withStamp(86, V86_STATEMENTS, { retires: V86_RETIRES }),
  withStamp(87, V87_STATEMENTS),
  withStamp(88, V88_STATEMENTS),
  withStamp(89, V89_STATEMENTS),
  withStamp(90, V90_STATEMENTS),
  withStamp(91, V91_STATEMENTS),
  withStamp(92, V92_STATEMENTS),
  withStamp(93, V93_STATEMENTS),
  withStamp(94, V94_STATEMENTS),
  withStamp(95, V95_STATEMENTS),
  withStamp(96, V96_STATEMENTS),
  withStamp(97, V97_STATEMENTS),
  withStamp(98, V98_STATEMENTS),
  withStamp(99, V99_STATEMENTS),
  withStamp(100, V100_STATEMENTS, { deploymentIndexes: V100_DEPLOYMENT_INDEXES }),
  withStamp(101, V101_STATEMENTS, { reaches: V101_REACHES }),
  withStamp(102, V102_STATEMENTS, { reaches: V102_REACHES }),
  withStamp(103, V103_STATEMENTS, { reaches: V103_REACHES }),
  withStamp(104, V104_STATEMENTS),
  withStamp(105, V105_STATEMENTS, { reaches: V105_REACHES, deploymentIndexes: V105_DEPLOYMENT_INDEXES }),
  withStamp(106, V106_STATEMENTS, { reaches: V106_REACHES }),
  withStamp(107, V107_STATEMENTS, { reaches: V107_REACHES }),
  withStamp(108, V108_STATEMENTS, { reaches: V108_REACHES }),
  withStamp(109, V109_STATEMENTS, { reaches: V109_REACHES }),
  withStamp(110, V110_STATEMENTS, { reaches: V110_REACHES, deploymentIndexes: V110_DEPLOYMENT_INDEXES }),
  withStamp(111, V111_STATEMENTS, { reaches: V111_REACHES, deploymentIndexes: V111_DEPLOYMENT_INDEXES }),
  withStamp(112, V112_STATEMENTS, { reaches: V112_REACHES }),
  withStamp(113, V113_STATEMENTS, { reaches: V113_REACHES }),
  withStamp(114, V114_STATEMENTS, { reaches: V114_REACHES }),
  withStamp(115, V115_STATEMENTS, { retires: V115_RETIRES, reaches: V115_REACHES }),
  withStamp(116, V116_STATEMENTS, { reaches: V116_REACHES }),
  ...RETIREMENT_SCHEMA_STEPS.map(stamp),
  ...UX_SCHEMA_STEPS.map(stamp),
  ...DROP_CONTENT_SCHEMA_STEPS.map(stamp),
  withStamp(465, V465_STATEMENTS, { reaches: V465_REACHES }),
  withStamp(466, V466_STATEMENTS, { reaches: V466_REACHES }),
  ...PUBLICATION_FACT_STEPS.map(stamp),
  ...PUBLICATION_QUEUE_STEPS.map(stamp),
  withStamp(535, V535_STATEMENTS, { reaches: V535_REACHES }),
  withStamp(536, V536_STATEMENTS, { reaches: V536_REACHES }),
  withStamp(537, V537_STATEMENTS, { deploymentIndexes: V537_DEPLOYMENT_INDEXES }),
  ...READ_COST_STEPS.map(stamp),
  withStamp(545, V545_STATEMENTS, { reaches: V545_REACHES }),
  ...LEARNING_SOURCE_STEPS.map(stamp),
  ...LEARNING_WORK_INDEX_STEPS.map(stamp),
  ...LEARNING_QUIET_STEPS.map(stamp),
  ...LEARNING_QUIET_MARGIN_STEPS.map(stamp),
  withStamp(693, V693_STATEMENTS, { reaches: V693_REACHES, deploymentIndexes: V693_DEPLOYMENT_INDEXES }),
  withStamp(694, V694_STATEMENTS, { reaches: V694_REACHES }),
  withStamp(695, V695_STATEMENTS, { reaches: V695_REACHES }),
  withStamp(696, V696_STATEMENTS, { reaches: V696_REACHES, deploymentIndexes: V696_DEPLOYMENT_INDEXES }),
  withStamp(697, V697_STATEMENTS, { reaches: V697_REACHES }),
  withStamp(698, V698_STATEMENTS, { reaches: V698_REACHES }),
  withStamp(699, V699_STATEMENTS, { reaches: V699_REACHES }),
  withStamp(700, V700_STATEMENTS, { reaches: V700_REACHES }),
  withStamp(701, V701_STATEMENTS, { reaches: V701_REACHES }),
  withStamp(702, V702_STATEMENTS, { reaches: V702_REACHES, deploymentIndexes: V702_DEPLOYMENT_INDEXES }),
  withStamp(703, V703_STATEMENTS, { reaches: V703_REACHES }),
  withStamp(704, V704_STATEMENTS, { reaches: V704_REACHES }),
  withStamp(705, V705_STATEMENTS, { reaches: V705_REACHES }),
  withStamp(706, V706_STATEMENTS, { reaches: V706_REACHES, deploymentIndexes: V706_DEPLOYMENT_INDEXES }),
  withStamp(707, V707_STATEMENTS, { reaches: V707_REACHES, deploymentIndexes: V707_DEPLOYMENT_INDEXES }),
  withStamp(708, V708_STATEMENTS, { reaches: V708_REACHES }),
  withStamp(709, V709_STATEMENTS, { retires: V709_RETIRES, reaches: V709_REACHES }),
  withStamp(710, V710_STATEMENTS, { reaches: V710_REACHES }),
  withStamp(711, V711_STATEMENTS, { reaches: V711_REACHES, deploymentIndexes: V711_DEPLOYMENT_INDEXES }),
  withStamp(712, V712_STATEMENTS, { reaches: V712_REACHES, deploymentIndexes: V712_DEPLOYMENT_INDEXES }),
  withStamp(V713, V713_STATEMENTS, { reaches: V713_REACHES, deploymentIndexes: V713_DEPLOYMENT_INDEXES }),
  withStamp(V714, V714_STATEMENTS, { reaches: V714_REACHES, deploymentIndexes: V714_DEPLOYMENT_INDEXES }),
  withStamp(V715, V715_STATEMENTS, { reaches: V715_REACHES }),
  withStamp(V716, V716_STATEMENTS, { reaches: V716_REACHES }),
  withStamp(V717, V717_STATEMENTS, { retires: V717_RETIRES, reaches: V717_REACHES }),
  withStamp(V718, V718_STATEMENTS, { reaches: V718_REACHES, deploymentIndexes: V718_DEPLOYMENT_INDEXES }),
  withStamp(V719, V719_STATEMENTS, { reaches: V719_REACHES, deploymentIndexes: V719_DEPLOYMENT_INDEXES }),
  withStamp(V720, V720_STATEMENTS, { retires: V720_RETIRES, reaches: V720_REACHES, deploymentIndexes: V720_DEPLOYMENT_INDEXES }),
  withStamp(V721, V721_STATEMENTS, { reaches: V721_REACHES, deploymentIndexes: V721_DEPLOYMENT_INDEXES }),
  withStamp(V722, V722_STATEMENTS, { retires: V722_RETIRES, reaches: V722_REACHES }),
  withStamp(V723, V723_STATEMENTS, { reaches: V723_REACHES, deploymentIndexes: V723_DEPLOYMENT_INDEXES }),
  withStamp(V724, V724_STATEMENTS, { reaches: V724_REACHES, deploymentIndexes: V724_DEPLOYMENT_INDEXES }),
  withStamp(V725, V725_STATEMENTS, { reaches: V725_REACHES }),
  withStamp(V726, V726_STATEMENTS, { reaches: V726_REACHES }),
  withStamp(V727, V727_STATEMENTS, { reaches: V727_REACHES, deploymentIndexes: V727_DEPLOYMENT_INDEXES }),
  ...SESSION_LIFECYCLE_STEPS.map(stamp),
  withStamp(V731, V731_STATEMENTS, { reaches: V731_REACHES, deploymentIndexes: V731_DEPLOYMENT_INDEXES }),
  ...V731_INDEX_STEPS.map(stamp),
  ...VNEXT_S6_INDEX_STEPS.map(stamp),
  withStamp(NEXT_S6, VNEXT_S6_STATEMENTS, { reaches: VNEXT_S6_REACHES, deploymentIndexes: VNEXT_S6_DEPLOYMENT_INDEXES }),
  ...CARD_SETTLE_AND_LOCATOR_STEPS.map(stamp),
  withStamp(NEXT_S8A2, NEXT_S8A2_STATEMENTS),
  ...VNEXT_S4B_STEPS.map(stamp),
  ...VNEXT_S2C_STEPS.map(stamp),
  ...VNEXT_S6B_STEPS.map(stamp),
  ...VNEXT_S2D_STEPS.map(stamp),
  ...VNEXT_S4B2_STEPS.map(stamp),
  ...VNEXT_S1C_STEPS.map(stamp),
  ...VNEXT_S2C2_STEPS.map(stamp),
  ...VNEXT_S2E_STEPS.map(stamp),
  ...VNEXT_S7_STEPS.map(stamp),
  ...VNEXT_S8B_STEPS.map(stamp),
  ...VNEXT_S5D_STEPS.map(stamp),
  ...VNEXT_S4C_STEPS.map(stamp),
  ...INGEST_RETIREMENT_STEPS.map(stamp),
  ...VNEXT_SEARCH_STEPS.map(stamp),
  ...VNEXT_S8C_STEPS.map(stamp),
  ...VNEXT_S9A_STEPS.map(stamp),
  ...SEARCH_RETIREMENT_STEPS.map(stamp),
  ...VNEXT_PLAN_CURATION_STEPS.map(stamp),
  ...PLAN_PAGE_STEPS.map(stamp),
  ...RUN_HOURS_STEPS.map(stamp),
  ...PULLED_WAITING_STEPS.map(stamp),
  ...RUN_LIVENESS_STEPS.map(stamp),
  ...RUN_DRIFT_STEPS.map(stamp),
  ...PUBLICATION_REOPEN_STEPS.map(stamp),
  ...CURATION_WHOLE_BASE_STEPS.map(stamp),
  ...LEARNING_WINDOW_STEPS.map(stamp),
  ...TURN_COVERAGE_STEPS.map(stamp),
  ...contextDeliverySteps(RECEIPTS_V89_BODY, [
    ...V89_STATEMENTS.filter(sql => /^CREATE (?:UNIQUE )?INDEX[^]* ON spore_injections /.test(sql)),
    ...V114_STATEMENTS.filter(sql => /^CREATE INDEX[^]* ON spore_injections /.test(sql)),
    ...V705_STATEMENTS.filter(sql => /^CREATE INDEX[^]* ON spore_injections\(/.test(sql)),
  ]).map(stamp),
  ...DIRECT_TITLE_STEPS.map(stamp),
  ...MACHINE_UPDATE_STEPS.map(stamp),
  ...TOOL_DELIVERY_STEPS.map(stamp),
  ...PUBLICATION_MARK_STEPS.map(stamp),
  ...REWIND_STEPS.map(stamp),
  ...ATTENTION_STEPS.map(stamp),
  ...CURATION_ANSWER_STEPS.map(stamp),
  ...CURATION_UNDO_STEPS.map(stamp),
  ...GITHUB_APP_PROJECT_STEPS.map(stamp),
  ...RUN_INTERRUPTION_STEPS.map(stamp),
  ...SESSION_ACTIVITY_STEPS.map(stamp),
  ...TELEMETRY_STEPS.map(stamp),
  ...TELEMETRY_EXACT_STEPS.map(stamp),
  ...NOTE_ORIGIN_STEPS.map(stamp),
  ...SESSION_CURRENT_STEPS.map(stamp),
  ...TURN_LEAD_STEPS.map(stamp),
  ...RUNNER_SECRET_HEALTH_STEPS.map(stamp),
  ...RUNNER_PAYER_STEPS.map(stamp),
  ...RUNNER_MACHINE_STEPS.map(stamp),
  ...RELEASE_WORK_GENERATION_STEPS.map(stamp),
  ...UNUSED_INDEX_RETIREMENT_STEPS.map(stamp),
  ...SESSION_PACK_STEPS.map(stamp),
  ...SESSION_DELETION_REACH_STEPS.map(stamp),
  ...MACHINE_LIVE_INDEX_RETIREMENT_STEPS.map(stamp),
  ...REPOSITORY_DISCONNECT_STEPS.map(stamp),
  ...REMOTE_BINDER_STEPS.map(stamp),
  ...SESSION_CONTENT_STEPS.map(stamp),
  ...EVENT_REFS_SESSION_INDEX_RETIREMENT_STEPS.map(stamp),
  ...SETTLED_SESSION_CONTENT_STEPS.map(stamp),
  ...TURN_ORDER_STEPS.map(stamp),
  stamp(SETUP_COMPLETION_STEP),
  stamp(INSTRUCTION_TURN_INDEX_STEP),
  stamp(SET_ASIDE_STEP),
  stamp(WORK_HISTORY_STEP),
  stamp(PROJECT_REMOTE_NAMES_STEP),
  stamp(RETIRE_WORKER_CONTACT_PHASE_STEP),
  stamp(RETIRE_WORKER_TABLES_STEP),
  stamp(SPEND_EXPIRY_STEP),
  stamp(SEARCH_SECTIONS_STEP),
  stamp(PROJECT_MEMBERSHIP_STEP),
  stamp(MEMBERSHIP_UPGRADE_STEP),
  stamp(STORE_SIZE_DAYS_STEP),
  stamp(DECISION_MODELS_STEP),
  stamp(ERASED_SPORES_STEP),
  stamp(TOKEN_KINDS_STEP),
  stamp(BLOB_ENCODING_STEP),
  stamp(DELEGATION_LABEL_STEP),
  ...ADMITTED_PAGES_STEPS.map(step => stamp(step)),
  ...ADMITTED_AGGREGATES_STEPS.map(step => stamp(step)),
  ...OWNERSHIP_READS_STEPS.map(step => stamp(step)),
  stamp(PROJECT_CHANGE_MARKS_STEP),
  ...ADMITTED_RETIREMENT_STEPS.map(step => stamp(step)),
  ...TELEMETRY_SCOPE_STEPS.map(step => stamp(step)),
  stamp(RETIRE_TELEMETRY_REPORTS_STEP),
  stamp(TELEMETRY_INTAKE_STEP),
  stamp(RETIRE_TELEMETRY_INDEXES_STEP),
  stamp(MEMBERSHIP_MARKS_STEP),
  stamp(MEMBERSHIP_SWITCH_STEP),
  stamp(WAITING_FOLDERS_STEP),
  stamp(EVENT_QUEUE_STEP),
  stamp(RETIRED_RUNNER_HARNESSES_STEP),
  stamp(SERVER_UPDATES_STEP),
  stamp(TRANSCRIPT_PIECES_STEP),
  stamp(EVENT_PAGE_REWRITE_STEP),
  stamp(AGENTS_LIST_STEP),
  stamp(DECISION_USES_STEP),
  stamp(CAPTURE_FOLDERS_STEP),
  stamp(BACKGROUND_WORK_STEP),
  stamp(READMISSION_STEP),
  stamp(HELD_PEOPLE_STEP),
  stamp(PLAN_CONTRIBUTORS_STEP),
  stamp(EARLIER_PLANS_STEP),
  stamp(REMOVED_PROJECTS_STEP),
  stamp(INVITED_NAMES_STEP),
  stamp(INVITED_PROJECTS_STEP),
  stamp(RETIRE_BACKUP_RETENTION_STEP),
  stamp(SEARCH_CHECK_STEP),
  stamp(SIGNAL_DECISIONS_STEP),
  stamp(TOOL_TURNS_STEP),
  stamp(SESSION_EVIDENCE_STEP),
  stamp(EVIDENCE_EXCHANGE_STEP),
  stamp(PLUGINS_STEP),
  stamp(TOOL_TURN_INDEX_STEP),
  stamp(STARTED_WITH_WORK_STEP),
  stamp(LEARN_AT_WORK_STEP),
  stamp(LEARNING_WAIT_STEP),
  stamp(TITLE_HOLD_STEP),
];

/** Every statement of every step, in application order. */
export const SCHEMA_DDL: readonly string[] = SCHEMA_STEPS.flatMap((s) => s.statements);
