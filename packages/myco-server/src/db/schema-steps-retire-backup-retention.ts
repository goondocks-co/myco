import { changing, retiring, type SchemaStep } from './schema-step.js';
import { NEXT_RETIRE_BACKUP_RETENTION } from './schema-vNEXT-retire-backup-retention.js';
import { BACKUP_WEEK_HEADS_PHASE, BACKUP_WEEK_HEADS_PROJECTION } from './storage/backup-week-heads.js';

const reason = 'No retention job reads the weekly backup selection or its generation.';
const retires = [
  ...retiring('trigger', ['backups_keep_set_insert', 'backups_keep_set_update', 'backups_keep_set_delete'], reason),
  ...retiring('table', [BACKUP_WEEK_HEADS_PROJECTION, 'backup_retention_state'], reason),
];

export const RETIRE_BACKUP_RETENTION_STEP: SchemaStep = {
  version: NEXT_RETIRE_BACKUP_RETENTION,
  statements: [
    ...retires.map(({ kind, name }) => `DROP ${kind.toUpperCase()} IF EXISTS ${name}`),
    `DELETE FROM projection_catchup WHERE projection='${BACKUP_WEEK_HEADS_PROJECTION}' AND phase='${BACKUP_WEEK_HEADS_PHASE}'`,
  ],
  retires,
  reaches: changing(['projection_catchup'], 'Remove the weekly backup cursor from the catch-up queue.'),
};
