import type { RelationalStore } from '../../core/adapters.js';
import type { ProjectCursor } from '../../read/project-cursor.js';
import type { AdmittedProjects } from '../../read/scope.js';
import { admittedStatement, bindNamed } from '../auth/admitted-page.js';
import { admittedProjectsBinds } from '../auth/visibility.js';
import { readSet } from '../index.js';
import { notTombstonedSql } from '../session-read-model.js';

interface CredentialEventRow { event_id: string; project_id: string; session_id: string; kind: string; created_at: number; received_at: number }

/** One page of a credential's events in the admitted Projects: the Project is tested before the limit counts an event. */
const page = (name: string, window: string) => admittedStatement<CredentialEventRow>(`credentialActivity.${name}`, `SELECT event_id,project_id,session_id,kind,created_at,received_at
  FROM events INDEXED BY idx_events_token_only WHERE token_id={token} AND project_id IN (SELECT project_id FROM v) AND ${notTombstonedSql('events')} ${window}
  ORDER BY created_at DESC,event_id DESC,project_id DESC LIMIT {limit}`, { archived: true });
const newest = page('newest', '');
const after = page('after', 'AND created_at<={at} AND (created_at<{at} OR (created_at={at} AND (event_id<{event} OR (event_id={event} AND project_id<{project}))))');

/** Up to `limit` events one credential wrote in the admitted Projects, newest first and after `cursor` when given. */
export async function credentialEvents(db: RelationalStore, token: string, admitted: AdmittedProjects, cursor: ProjectCursor | null, limit: number): Promise<CredentialEventRow[]> {
  const [rows] = await readSet(db, bindNamed(cursor === null ? newest : after, { ...admittedProjectsBinds(admitted), token, limit,
    ...(cursor === null ? {} : { at: cursor.createdAt, event: cursor.id, project: cursor.projectId }) }));
  return rows;
}
