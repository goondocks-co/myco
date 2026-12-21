import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_RETIRED_RUNNER_HARNESSES } from './schema-vNEXT-retired-runner-harnesses.js';

const retired = "('cursor','grok-build')";
const fallbackArray = "CASE WHEN json_valid(deployment_settings.value) THEN CASE WHEN json_type(deployment_settings.value)='array' THEN deployment_settings.value END END";
const taskDocument = "CASE WHEN json_valid(deployment_settings.value) THEN CASE WHEN json_type(deployment_settings.value)='object' THEN deployment_settings.value END END";
const removedOverride = `CASE WHEN entry.type='object' THEN json_extract(entry.value, '$.harness') IN ${retired} END`;

export const RETIRED_RUNNER_HARNESSES_STEP: SchemaStep = {
  version: NEXT_RETIRED_RUNNER_HARNESSES,
  statements: [
    `DELETE FROM deployment_settings WHERE leaf='worker.harness'
      AND CASE WHEN json_valid(value) THEN json_extract(value, '$') IN ${retired} END`,
    `UPDATE deployment_settings SET value=(
        SELECT json_group_array(deployment_settings.value -> item.fullkey ORDER BY item.key)
        FROM json_each(${fallbackArray}) item
        WHERE item.type<>'text' OR item.atom NOT IN ${retired}
      ), write_id=lower(hex(randomblob(16)))
      WHERE leaf='worker.harness_fallback'
        AND EXISTS (SELECT 1 FROM json_each(${fallbackArray}) item WHERE item.type='text' AND item.atom IN ${retired})`,
    `UPDATE deployment_settings SET value=(
        SELECT json_group_object(entry.key, json(CASE WHEN ${removedOverride}
          THEN json_remove(entry.value, '$.harness', '$.model')
          ELSE deployment_settings.value -> entry.fullkey END))
        FROM json_each(${taskDocument}) entry
      ), write_id=lower(hex(randomblob(16)))
      WHERE leaf='agent.tasks'
        AND EXISTS (SELECT 1 FROM json_each(${taskDocument}) entry WHERE ${removedOverride})`,
    `DELETE FROM deployment_secrets WHERE name IN ${retired}`,
  ],
  reaches: [
    ...changing(['deployment_settings'], 'Remove retired runner preferences and model pins while preserving other task settings.'),
    ...changing(['deployment_secrets'], 'Delete the stored keys belonging to retired runner harnesses.'),
  ],
};
