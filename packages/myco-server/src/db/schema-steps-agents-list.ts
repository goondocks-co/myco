import { NEXT_AGENTS_LIST } from './schema-vNEXT-agents-list.js';
import { STORED_KEY_READER_CODES } from '@goondocks/myco-shared/run-diagnostic';
import { loginRetryStatements } from './schema-v694.js';
import { runTargetDeletedSql } from './sessions/deletion-references.js';
import { changing, retiring, type SchemaStep } from './schema-step.js';

/** Each agent a list can name: what its own sign-in is called, its provider, and the slot its stored key sat in. */
const AGENTS = `(SELECT column1 AS agent,column2 AS provider,column3 AS slot,column4 AS name FROM (VALUES
  ('claude-code','anthropic','anthropic','Claude Code sign-in'),('codex','openai','codex','Codex sign-in'),
  ('opencode','anthropic','anthropic','OpenCode sign-in'),('antigravity','google',NULL,'Antigravity sign-in')))`;
/** Each slot a stored key sat in: its provider and the name its login takes. */
const SLOTS = `(SELECT column1 AS slot,column2 AS provider,column3 AS name FROM (VALUES
  ('anthropic','anthropic','Anthropic'),('codex','openai','OpenAI for Codex'),('openai','openai','OpenAI'),
  ('openrouter','openrouter','OpenRouter'),('single-turn','own','Own model address'),('typesafe','typesafe','TypeSafe')))`;

const text = (leaf: string) => `(SELECT value FROM deployment_settings WHERE leaf='${leaf}')`;
const list = (value: string) => `CASE WHEN json_valid(${value}) THEN CASE WHEN json_type(${value})='array' THEN ${value} ELSE '[]' END ELSE '[]' END`;

/** The agents saved by name: the chosen one, then the fallback order. */
const NAMED = `SELECT -1 AS ord,trim(item.atom) AS agent FROM json_each(CASE WHEN json_valid(${text('worker.harness')}) THEN json_array(json(${text('worker.harness')})) ELSE '[]' END) item
    WHERE item.type='text' AND trim(item.atom)<>''
  UNION ALL SELECT item.key,trim(item.atom) FROM json_each(${list(text('worker.harness_fallback'))}) item WHERE item.type='text' AND trim(item.atom)<>''`;
/** With none saved, the agents live runners offer, in the order they offer them. */
const OFFERED = `SELECT item.key,json_extract(item.value,'$.id') FROM runner_contacts c JOIN runners r ON r.id=c.runner_id AND r.state<>'removed',
    json_each(${list('c.offers')}) item WHERE item.type='object' AND json_extract(item.value,'$.installed') IS NOT 0 AND NOT EXISTS (SELECT 1 FROM named)`;

/** Each live runner's list, and the list a runner with no saved choices has, under the empty id. */
const MOVE = `WITH named(ord,agent) AS (${NAMED}),
  wanted(agent,provider,slot,ord) AS (SELECT a.agent,a.provider,a.slot,MIN(w.ord) FROM ${AGENTS} a JOIN (SELECT ord,agent FROM named UNION ALL ${OFFERED}) w ON w.agent=a.agent GROUP BY a.agent),
  judged(runner_id,ord,agent,slot,kind,choice) AS (SELECT r.id,w.ord,w.agent,w.slot,json_type(r.choices,'$."'||w.agent||'"'),json_extract(r.choices,'$."'||w.agent||'"')
    FROM (SELECT '' AS id,'{}' AS choices UNION ALL SELECT id,credential_choices FROM runners WHERE state<>'removed') r JOIN wanted w),
  used(runner_id,ord,part,agent,login_id) AS (
    SELECT runner_id,ord,0,agent,CASE WHEN kind IS NULL OR (kind='text' AND choice='own') THEN 'lg_own_'||agent
      WHEN kind='text' AND choice IN ('stored','stored-first') AND slot IS NOT NULL THEN 'lg_'||slot ELSE 'lg_unread_'||agent END FROM judged
    UNION ALL SELECT runner_id,ord,1,agent,'lg_own_'||agent FROM judged WHERE kind='text' AND choice='stored-first' AND slot IS NOT NULL)
  INSERT INTO _agents_move(runner_id,position,agent,login_id)
  SELECT runner_id,ROW_NUMBER() OVER (PARTITION BY runner_id ORDER BY ord,agent,part)-1,agent,login_id FROM used`;

/** Runner lists that differ from the server's; the server's is the one most runners have, and the oldest runner's on a tie. */
const SHAPES = `SELECT r.id AS runner_id,r.created_at,(SELECT json_group_array(m.agent||' '||m.login_id ORDER BY m.position) FROM _agents_move m WHERE m.runner_id=r.id) AS shape
  FROM runners r WHERE r.state<>'removed'`;
const SERVER_LIST_OF = `COALESCE((SELECT s.runner_id FROM (${SHAPES}) s ORDER BY (SELECT COUNT(*) FROM (${SHAPES}) o WHERE o.shape=s.shape) DESC,s.created_at,s.runner_id LIMIT 1),'')`;

const tierSettings = (map: 'reasoning_map' | 'effort_map', agent: string) => `json_object(${['low', 'default', 'high'].map(tier =>
  `'${tier}',(SELECT CASE WHEN json_valid(s.value) THEN json_extract(s.value,'$') END FROM deployment_settings s WHERE s.leaf='agent.${map}.'||${agent}||'.${tier}')`).join(',')})`;
const settingAgent = (prefix: string) => `SELECT substr(leaf,${prefix.length + 1},instr(substr(leaf,${prefix.length + 1}),'.')-1) AS agent FROM deployment_settings WHERE leaf GLOB '${prefix}*.*'`;

const MOVED_LEAVES = `(leaf IN ('worker.harness','worker.harness_fallback') OR leaf GLOB 'agent.reasoning_map.*' OR leaf GLOB 'agent.effort_map.*')`;

/** How a run is recorded when its login or model failed, so its work goes on to the next entry uncounted. */
const ENTRY_FAILED = ['agent_not_signed_in', 'agent_out_of_credit', 'agent_invalid_key', 'agent_rate_limited', 'agent_model_refused', 'model_not_applied', ...Object.values(STORED_KEY_READER_CODES)];

export const AGENTS_LIST_STEP: SchemaStep = {
  version: NEXT_AGENTS_LIST,
  statements: [
    `CREATE TABLE IF NOT EXISTS logins (
      id TEXT PRIMARY KEY, provider TEXT NOT NULL,
      kind TEXT CHECK (kind IS NULL OR kind IN ('token','api-key','runner-sign-in','machine-sign-in')),
      name TEXT NOT NULL, agent TEXT, sealed_name TEXT UNIQUE,
      ends_at INTEGER, created_at INTEGER NOT NULL, created_by TEXT, draft_until INTEGER, removed_at INTEGER,
      CHECK ((agent IS NULL) = (sealed_name IS NOT NULL)))`,
    `CREATE TABLE IF NOT EXISTS work_lists (
      runner_id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK (revision>0), chosen INTEGER NOT NULL CHECK (chosen IN (0,1)),
      changed_at INTEGER, changed_by TEXT) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS work_entries (
      id TEXT PRIMARY KEY, runner_id TEXT NOT NULL, position INTEGER NOT NULL, agent TEXT NOT NULL, login_id TEXT NOT NULL,
      models TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(models)), efforts TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(efforts)),
      removed_at INTEGER)`,
    'CREATE INDEX IF NOT EXISTS idx_work_entries_list ON work_entries(runner_id,position)',
    `CREATE TABLE IF NOT EXISTS agent_models (
      agent TEXT PRIMARY KEY, models TEXT NOT NULL CHECK (json_valid(models)), efforts TEXT NOT NULL CHECK (json_valid(efforts))) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS login_health (
      login_id TEXT NOT NULL, runner_id TEXT NOT NULL, version TEXT NOT NULL, failure TEXT, since INTEGER, failed_at INTEGER, retry_at INTEGER, probe TEXT,
      PRIMARY KEY (login_id,runner_id)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS entry_proofs (
      runner_id TEXT NOT NULL, login_id TEXT NOT NULL, agent TEXT NOT NULL, model TEXT NOT NULL, effort TEXT NOT NULL,
      version TEXT NOT NULL, agent_version TEXT NOT NULL, worked INTEGER NOT NULL CHECK (worked IN (0,1)), at INTEGER NOT NULL,
      PRIMARY KEY (runner_id,login_id,agent,model,effort)) WITHOUT ROWID`,
    `CREATE TABLE IF NOT EXISTS agent_tests (
      id TEXT PRIMARY KEY, runner_id TEXT NOT NULL, agent TEXT NOT NULL, login_id TEXT NOT NULL, version TEXT NOT NULL,
      model TEXT NOT NULL, effort TEXT, sign_in INTEGER NOT NULL, agent_version TEXT,
      state TEXT NOT NULL CHECK (state IN ('waiting','running','worked','failed')), done TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(done)),
      approve TEXT, problem TEXT, created_at INTEGER NOT NULL, created_by TEXT NOT NULL, claimed_at INTEGER, ends_at INTEGER NOT NULL,
      finished_at INTEGER, cost_usd REAL NOT NULL DEFAULT 0 CHECK (cost_usd>=0))`,
    "CREATE INDEX IF NOT EXISTS idx_agent_tests_open ON agent_tests(runner_id,created_at) WHERE state IN ('waiting','running')",
    'CREATE INDEX IF NOT EXISTS idx_agent_tests_claimed ON agent_tests(claimed_at)',
    'CREATE INDEX IF NOT EXISTS idx_agent_tests_created ON agent_tests(created_at)',
    ...['entry_id TEXT', 'login_id TEXT', 'login_version TEXT', 'login_kind TEXT', 'login_name TEXT', 'login_pays TEXT', "entries_tried TEXT NOT NULL DEFAULT '[]'"]
      .map(column => `ALTER TABLE agent_runs ADD COLUMN ${column}`),
    ...['entry_id TEXT', 'login_id TEXT', 'login_kind TEXT', 'login_name TEXT', 'login_pays TEXT']
      .map(column => `ALTER TABLE agent_run_attempts ADD COLUMN ${column}`),

    'CREATE TABLE IF NOT EXISTS _agents_move (runner_id TEXT NOT NULL,position INTEGER NOT NULL,agent TEXT NOT NULL,login_id TEXT NOT NULL,PRIMARY KEY(runner_id,position))',
    'DELETE FROM _agents_move',
    MOVE,
    `INSERT OR IGNORE INTO logins(id,provider,name,sealed_name,created_at,created_by)
      SELECT 'lg_'||s.slot,s.provider,s.name,s.slot,COALESCE(k.updated_at,unixepoch()*1000),k.updated_by FROM ${SLOTS} s
      LEFT JOIN deployment_secrets k ON k.name=s.slot WHERE k.name IS NOT NULL OR EXISTS (SELECT 1 FROM _agents_move m WHERE m.login_id='lg_'||s.slot)`,
    `INSERT OR IGNORE INTO logins(id,provider,kind,name,agent,created_at)
      SELECT 'lg_own_'||a.agent,a.provider,'machine-sign-in',a.name,a.agent,unixepoch()*1000 FROM ${AGENTS} a
      WHERE EXISTS (SELECT 1 FROM _agents_move m WHERE m.login_id='lg_own_'||a.agent)`,
    `INSERT OR IGNORE INTO logins(id,provider,name,sealed_name,created_at)
      SELECT 'lg_unread_'||a.agent,a.provider,'Login to choose again','login:lg_unread_'||a.agent,unixepoch()*1000 FROM ${AGENTS} a
      WHERE EXISTS (SELECT 1 FROM _agents_move m WHERE m.login_id='lg_unread_'||a.agent)`,
    `INSERT OR IGNORE INTO agent_models(agent,models,efforts)
      SELECT agent,${tierSettings('reasoning_map', 'agent')},${tierSettings('effort_map', 'agent')} FROM (${settingAgent('agent.reasoning_map.')} UNION ${settingAgent('agent.effort_map.')})`,
    `INSERT INTO work_entries(id,runner_id,position,agent,login_id,models,efforts)
      SELECT 'we_'||lower(hex(randomblob(12))),l.runner_id,m.position,m.agent,m.login_id,COALESCE(p.models,'{}'),COALESCE(p.efforts,'{}')
      FROM (SELECT '' AS runner_id,${SERVER_LIST_OF} AS list_of
        UNION ALL SELECT s.runner_id,s.runner_id FROM (${SHAPES}) s
          WHERE s.shape<>(SELECT json_group_array(m.agent||' '||m.login_id ORDER BY m.position) FROM _agents_move m WHERE m.runner_id=${SERVER_LIST_OF})) l
      JOIN _agents_move m ON m.runner_id=l.list_of LEFT JOIN agent_models p ON p.agent=m.agent
      WHERE NOT EXISTS (SELECT 1 FROM work_lists)`,
    `INSERT OR IGNORE INTO work_lists(runner_id,revision,chosen)
      SELECT '',1,EXISTS (SELECT 1 FROM (${NAMED})) UNION ALL SELECT DISTINCT runner_id,1,1 FROM work_entries WHERE runner_id<>''`,
    'DROP TABLE _agents_move',

    `INSERT OR IGNORE INTO login_health(login_id,runner_id,version,failure,since,failed_at,retry_at)
      SELECT 'lg_'||name,'',iv,runner_failure,runner_failure_since,COALESCE(runner_failure_since,0),runner_retry_at FROM deployment_secrets WHERE runner_failure IS NOT NULL`,
    `INSERT OR IGNORE INTO retired_deployment_settings(leaf,value,updated_at,updated_by,retired_at)
      SELECT leaf,value,updated_at,updated_by,unixepoch()*1000 FROM deployment_settings WHERE ${MOVED_LEAVES}`,
    `DELETE FROM deployment_settings WHERE ${MOVED_LEAVES}`,
    `DELETE FROM deployment_setting_resets WHERE ${MOVED_LEAVES}`,
    "UPDATE runners SET credential_choices='{}',credential_choice_times='{}' WHERE credential_choices<>'{}' OR credential_choice_times<>'{}'",
    "UPDATE device_requests SET runner_credential_choices='{}' WHERE runner_credential_choices<>'{}'",
    'DROP TRIGGER IF EXISTS agent_run_login_retry',
    ...loginRetryStatements(ENTRY_FAILED.filter(code => code !== 'agent_not_signed_in'), ` AND NOT ${runTargetDeletedSql('NEW')}`),
    'DROP TRIGGER IF EXISTS curation_runner_secret_retry',
    `CREATE TRIGGER IF NOT EXISTS curation_login_retry AFTER UPDATE OF status ON agent_runs
      WHEN OLD.status='running' AND NEW.status='failed' AND NEW.task='curate-spores' AND NEW.error_code IN (${ENTRY_FAILED.map(code => `'${code}'`).join(',')}) BEGIN
        UPDATE spore_curation_work SET due_at=MIN(due_at,NEW.completed_at),failures=failures-1,
          first_started_at=CASE WHEN failures=1 THEN NULL ELSE first_started_at END
          WHERE project_id=NEW.project_id AND run_id=NEW.id AND decision IS NULL AND failures>0;
      END`,
    'DROP TRIGGER IF EXISTS runner_secret_end',
    'DROP TRIGGER IF EXISTS runner_secret_replaced',
    'DROP TRIGGER IF EXISTS runner_secret_failure_since',
  ],
  deploymentIndexes: [
    { index: 'idx_work_entries_list', read: 'every claim and reader takes the server\'s list and each runner\'s own whole' },
    { index: 'idx_agent_tests_open', read: 'a claim seeks the oldest test waiting for its runner' },
    { index: 'idx_agent_tests_claimed', read: 'the work budget sums the tests claimed in its window' },
    { index: 'idx_agent_tests_created', read: 'the sweep removes the tests older than that window' },
  ],
  retires: [
    ...retiring('trigger', ['runner_secret_end', 'runner_secret_replaced', 'runner_secret_failure_since'], 'A login’s failures are kept beside it, for a sign-in on a runner as for a stored key.'),
    ...retiring('trigger', ['card_run_retry', 'agent_run_login_retry', 'curation_runner_secret_retry'], 'An attempt whose login or model failed is not counted against its work, whichever way it failed.'),
  ],
  reaches: [
    ...changing(['agent_runs', 'agent_run_attempts'], 'Each run keeps the entry and login that did it, and the entries it already tried.'),
    ...changing(['retired_deployment_settings', 'deployment_settings', 'deployment_setting_resets'], 'The saved agent, fallback order, models and efforts move to the list.'),
    ...changing(['runners', 'device_requests'], 'Who pays is said by each entry’s login, not by a choice on the runner.'),
  ],
};
