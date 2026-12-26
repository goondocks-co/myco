import { trigger } from './ddl.js';
import { changing, reaching, type SchemaStep } from './schema-step.js';
import { NEXT_BACKGROUND_WORK } from './schema-vNEXT-background-work.js';

const attentionMoved = "UPDATE change_marks SET revision=revision+1 WHERE kind='attention'";
/** `material` parks a row until a trigger wakes it, so an archived Project's rows are looked at again only once it is back. */
const PARKED = "ready=0,waits='material',due_at=0,checks=0";

/** What the server's own work keeps between wakes: each job's failures in a row, an unfinished space estimate, and the titles of archived Projects parked. */
export const BACKGROUND_WORK_STEP: SchemaStep = {
  version: NEXT_BACKGROUND_WORK,
  statements: [
    `CREATE TABLE IF NOT EXISTS job_failures (
      job TEXT PRIMARY KEY, failures INTEGER NOT NULL CHECK(failures>=1), first_failed_at INTEGER NOT NULL,
      last_failed_at INTEGER NOT NULL, reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 64)) WITHOUT ROWID`,
    ...['INSERT', 'UPDATE', 'DELETE'].map(event => trigger(`change_mark_attention_job_${event.toLowerCase()}`, 'job_failures', event, attentionMoved).sql),
    'ALTER TABLE store_size_days ADD COLUMN sampling TEXT',
    trigger('projects_title_work_archived', 'projects', 'UPDATE OF archived_at',
      `UPDATE session_title_work SET ${PARKED} WHERE project_id=NEW.project_id AND ready=1`,
      'OLD.archived_at IS NULL AND NEW.archived_at IS NOT NULL').sql,
    trigger('projects_work_restored', 'projects', 'UPDATE OF archived_at', [
      `UPDATE session_title_work SET waits='timer',due_at=OLD.archived_at,checks=0 WHERE project_id=NEW.project_id AND ready=0 AND waits='material'`,
      'UPDATE spore_curation_changes SET dirty=1 WHERE project_id=NEW.project_id AND dirty=0',
    ], 'OLD.archived_at IS NOT NULL AND NEW.archived_at IS NULL').sql,
    `UPDATE session_title_work SET ${PARKED} WHERE ready=1 AND project_id IN (SELECT project_id FROM projects WHERE archived_at IS NOT NULL)`,
  ],
  reaches: [
    ...reaching(['projects'], 'Archiving a Project parks its title work in the same commit, and bringing it back wakes that work and its curation.'),
    ...changing(['session_title_work'], 'Ready titles of Projects already archived leave the ready order.'),
    ...changing(['store_size_days'], 'A day keeps the part of its space estimate that is done, so later wakes finish it.'),
  ],
};
