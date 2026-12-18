import { telemetryCreatorProjectsSql } from '../auth/visibility.js';
import { notTombstonedSql } from '../session-read-model.js';

/** Unrevoked keys whose creator may receive spans in `projectSlot`, ordered by key id when needed. */
export const eligibleKeysForProjectSql = (projectSlot: string, extraWhere = ''): string =>
  `SELECT k.id AS key_id, k.label, k.created_by
    FROM telemetry_keys k INDEXED BY idx_telemetry_live_key
    WHERE k.revoked_at IS NULL${extraWhere}
      AND EXISTS(${telemetryCreatorProjectsSql('k.created_by', ` AND p.project_id=${projectSlot}`)})`;

/**
 * Shared resolution CTE: for one unrevoked telemetry key and a set of distinct conversation ids,
 * resolves each id inside the creator's active Projects, seeking at most two live sessions and emitting
 * only the sole match. Used by candidate lookup and publication recheck.
 */
export const uniqueCreatorSessionsCte = (keySlot: string, idsSql: string): string => {
  const keyCreator = `(SELECT k.created_by FROM telemetry_keys k WHERE k.id=${keySlot} AND k.revoked_at IS NULL)`;
  return `creator_projects AS MATERIALIZED (
    ${telemetryCreatorProjectsSql(keyCreator)}
  ),
  named_ids AS (${idsSql}),
  matched_ids AS MATERIALIZED (
    SELECT n.id,
      (SELECT json_group_array(project_id) FROM (
        SELECT cp.project_id
        FROM creator_projects cp
        CROSS JOIN sessions s ON s.project_id=cp.project_id AND s.session_id=n.id
        WHERE ${notTombstonedSql('s')}
        LIMIT 2
      )) AS projects
    FROM named_ids n
  ),
  unique_sessions AS MATERIALIZED (
    SELECT id, json_extract(projects,'$[0]') AS project_id
    FROM matched_ids
    WHERE json_array_length(projects)=1
  )`;
};

/**
 * Unrevoked keys whose creator may receive in `projectSlot` and holds no other active Project
 * with a live session of `sessionSlot`, gated on at least one stored invocation for the pair.
 */
export const eligibleInvocationKeysCte = (projectSlot: string, sessionSlot: string): string =>
  `active_target AS MATERIALIZED (
    SELECT 1 FROM telemetry_resolutions probe INDEXED BY idx_telemetry_invocation_window
    WHERE probe.project_id=${projectSlot} AND probe.session_id=${sessionSlot} AND probe.invocation=1 LIMIT 1
  ),
  member_keys AS MATERIALIZED (
    SELECT k.id AS key_id, k.label, k.created_by
    FROM active_target
    CROSS JOIN telemetry_keys k INDEXED BY idx_telemetry_live_key
    WHERE k.revoked_at IS NULL
      AND EXISTS(${telemetryCreatorProjectsSql('k.created_by', ` AND p.project_id=${projectSlot}`)})
  ),
  eligible_keys AS MATERIALIZED (
    SELECT mk.key_id, mk.label
    FROM member_keys mk
    WHERE NOT EXISTS (
      ${telemetryCreatorProjectsSql(
        'mk.created_by',
        ` AND p.project_id<>${projectSlot} AND EXISTS (SELECT 1 FROM sessions other_s
          WHERE other_s.project_id=p.project_id AND other_s.session_id=${sessionSlot} AND ${notTombstonedSql('other_s')})`,
      )}
    )
  )`;
