/**
 * `myco_outcomes` over what sessions reported they created.
 *
 * `report` records one pull request, issue, tag, release or deploy against the caller's own session, the session the
 * prompt hook named to its agent: only a session the addressed Project holds under the caller's machine and has not
 * deleted is admitted. The write lands through `reportSessionArtifact`, the one writer, which admits the kind, id and URL; the same report again answers the stored row, and the same artifact under a different URL is refused. `list` reads one session's reports
 * through `listSessionArtifacts`, the read the dashboard serves.
 */
import type { ToolReader } from '../../auth/operation-handler.js';
import type { ToolChange } from '../../core/tool-changes.js';
import { listSessionArtifacts, shape } from '../../read/session-artifacts.js';
import { sessions_sessionInScope as sessionInScope } from '../../read/catalog/sessions.js';
import { failure } from '../context.js';
import { snake } from '../shape.js';
import type { ToolInput } from '../validate.js';

export const ARTIFACT_CONFLICT_REASON = 'this artifact was already reported for this session with a different url';

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined);

/** The one refusal for a `session_id` this caller may not name, whatever the cause. */
const SESSION_NOT_FOUND = 'session_id not found';

export async function handleOutcomeReport(input: ToolInput, { report }: ToolChange<'reportOutcome'>): Promise<unknown> {
  const sessionId = str(input.session_id);
  if (sessionId === undefined) return failure('session_id is required for op: report');
  const reported = await report({ sessionId, kind: input.kind, artifactId: input.artifact_id, url: input.url });
  if (reported.outcome === 'refused') return failure(reported.reason);
  if (reported.outcome === 'no_session') return failure(SESSION_NOT_FOUND);
  if (reported.outcome === 'conflict') return failure(ARTIFACT_CONFLICT_REASON);
  return { ...snake<Record<string, unknown>>(shape(reported.artifact)), session_id: sessionId, created: reported.outcome === 'created' };
}

export async function handleOutcomes(input: ToolInput, { db, key }: Pick<ToolReader, 'db' | 'key'>): Promise<unknown> {
  const sessionId = str(input.session_id);
  if (sessionId === undefined) return failure('session_id is required for op: list');
  if (!(await sessionInScope(db, key, sessionId))) return failure(SESSION_NOT_FOUND);
  const listed = await listSessionArtifacts(db, key, sessionId, { limit: int(input.limit), cursor: str(input.cursor) });
  if (listed === null) return failure('malformed cursor');
  return { artifacts: listed.rows.map((row) => snake<Record<string, unknown>>(row)), cursor: listed.cursor };
}
