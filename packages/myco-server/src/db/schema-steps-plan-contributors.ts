import { changed, trigger } from './ddl.js';
import { PROJECT_ID_GRAMMAR } from './project-id.js';
import { changing, reaching, type SchemaStep } from './schema-step.js';
import { NEXT_EARLIER_PLANS } from './schema-vNEXT-earlier-plans.js';
import { NEXT_PLAN_CONTRIBUTORS } from './schema-vNEXT-plan-contributors.js';

/** The member a credential belongs to, or the empty name of somebody the server cannot name. */
const memberOf = (token: string) => `COALESCE((SELECT c.member_id FROM member_credentials c WHERE c.id=${token}),'')`;
/** A plan's editor that is a person: Myco's own plan curation is not one. */
const isPerson = (editor: string) => `${editor} IS NOT NULL AND ${editor}<>'curation'`;
/** Adds one person to a plan's contributors, selecting nothing where the plan already names them: a trigger takes the conflict policy of the statement that fired it. */
const record = (member: string, when = '1') => `INSERT INTO plan_contributors(project_id,plan_key,member_id)
  SELECT NEW.project_id,NEW.plan_key,w.member_id FROM (SELECT ${member} AS member_id) w WHERE ${when}
    AND NOT EXISTS (SELECT 1 FROM plan_contributors k WHERE k.project_id=NEW.project_id AND k.plan_key=NEW.plan_key AND k.member_id=w.member_id)`;
const recordBoth = [record(memberOf('NEW.token_id')), record('NEW.updated_by', isPerson('NEW.updated_by'))];
const fill = (select: string) => `INSERT INTO plan_contributors(project_id,plan_key,member_id) ${select} ON CONFLICT DO NOTHING`;

/**
 * Who worked on each plan: every member whose credential saved it or who edited it, once, and the empty name for a
 * credential the server does not hold. The plan's own row names only its latest writer. A save is recorded before the
 * insert it arrives as, so one that changes nothing in the stored row counts too.
 */
export const PLAN_CONTRIBUTORS_STEP: SchemaStep = {
  version: NEXT_PLAN_CONTRIBUTORS,
  statements: [
    `CREATE TABLE IF NOT EXISTS plan_contributors(project_id TEXT NOT NULL CHECK (${PROJECT_ID_GRAMMAR}),plan_key TEXT NOT NULL,member_id TEXT NOT NULL,
      PRIMARY KEY(project_id,plan_key,member_id)) WITHOUT ROWID`,
    `CREATE TRIGGER IF NOT EXISTS plan_contributors_save BEFORE INSERT ON plans BEGIN ${recordBoth.join('; ')}; END`,
    trigger('plan_contributors_edit', 'plans', 'UPDATE OF token_id,updated_by', recordBoth, changed(['token_id', 'updated_by'])).sql,
    fill(`SELECT p.project_id,p.plan_key,${memberOf('p.token_id')} FROM plans p WHERE true`),
    fill(`SELECT p.project_id,p.plan_key,p.updated_by FROM plans p WHERE ${isPerson('p.updated_by')}`),
    fill(`SELECT DISTINCT p.project_id,p.plan_key,${memberOf('s.created_by_token_id')} FROM document_plan_keys d
      CROSS JOIN plans p ON p.project_id=d.project_id AND p.plan_key=d.plan_key
      LEFT JOIN sessions s ON s.project_id=d.project_id AND s.session_id=d.session_id WHERE true`),
  ],
  reaches: reaching(['plans'], 'Who worked on a plan is kept as each save and edit is stored: the plan\'s own row names only its latest writer.'),
};

/**
 * A plan stored before its contributors were kept may have been saved by somebody none of its rows names any more. It
 * gets the empty name, so its session stays an administrator's to delete.
 */
export const EARLIER_PLANS_STEP: SchemaStep = {
  version: NEXT_EARLIER_PLANS,
  statements: [fill("SELECT p.project_id,p.plan_key,'' FROM plans p WHERE true")],
  reaches: changing(['plan_contributors'], 'A plan that is there already counts as one somebody unknown may have worked on.'),
};
