import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_RETIRED_RUNNER_HARNESSES } from './schema-vNEXT-retired-runner-harnesses.js';

const retired = "('cursor','grok-build')";
const archivedFallback = 'worker.harness_fallback.retired_runner_harnesses';
const fallbackArray = "CASE WHEN json_valid(deployment_settings.value) THEN CASE WHEN json_type(deployment_settings.value)='array' THEN deployment_settings.value END END";
const affectedFallback = `leaf='worker.harness_fallback'
  AND EXISTS (SELECT 1 FROM json_each(${fallbackArray}) item WHERE item.type='text' AND item.atom IN ${retired})
  AND EXISTS (SELECT 1 FROM json_each(${fallbackArray}) item WHERE item.type<>'text' OR item.atom NOT IN ${retired})`;

export const RETIRED_RUNNER_HARNESSES_STEP: SchemaStep = {
  version: NEXT_RETIRED_RUNNER_HARNESSES,
  statements: [
    `INSERT OR IGNORE INTO retired_deployment_settings (leaf,value,updated_at,updated_by,retired_at)
      SELECT '${archivedFallback}',value,updated_at,updated_by,unixepoch()*1000
      FROM deployment_settings WHERE ${affectedFallback}`,
    'CREATE TABLE IF NOT EXISTS _retired_runner_fallback_archive (ok INTEGER NOT NULL CHECK (ok=1))',
    `INSERT INTO _retired_runner_fallback_archive(ok) SELECT NOT EXISTS (
      SELECT 1 FROM deployment_settings WHERE ${affectedFallback}
      AND NOT EXISTS (SELECT 1 FROM retired_deployment_settings saved WHERE saved.leaf='${archivedFallback}'
        AND saved.value=deployment_settings.value AND saved.updated_at=deployment_settings.updated_at AND saved.updated_by=deployment_settings.updated_by))`,
    'DROP TABLE _retired_runner_fallback_archive',
    `UPDATE deployment_settings SET value=(
        SELECT json_group_array(deployment_settings.value -> item.fullkey ORDER BY item.key)
        FROM json_each(${fallbackArray}) item
        WHERE item.type<>'text' OR item.atom NOT IN ${retired}
      ), write_id=lower(hex(randomblob(16)))
      WHERE ${affectedFallback}`,
    `UPDATE device_requests SET runner_credential_choices=(
        SELECT json_group_object(item.key, device_requests.runner_credential_choices -> item.fullkey)
        FROM json_each(device_requests.runner_credential_choices) item WHERE item.key NOT IN ${retired}
      )
      WHERE subject='runner' AND decision IS NULL
        AND EXISTS (SELECT 1 FROM json_each(runner_credential_choices) item WHERE item.key IN ${retired})`,
    `DELETE FROM deployment_secrets WHERE name IN ${retired}`,
  ],
  reaches: [
    ...changing(['retired_deployment_settings'], 'Preserve the original fallback choices and their attribution.'),
    ...changing(['deployment_settings'], 'Remove retired runners from a fallback order that keeps a supported agent; an order of retired agents only stays, held.'),
    ...changing(['device_requests'], 'Remove retired runner sign-ins from undecided requests while retaining supported choices.'),
    ...changing(['deployment_secrets'], 'Delete the stored keys belonging to retired runner harnesses.'),
  ],
};
