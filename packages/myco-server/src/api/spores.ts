import { dashboardPolicies } from '../auth/http-authorization.js';
import { machineOperation, sporeOperation, type SporeMachine } from '../auth/operation-handler.js';
import { listSporePage, sporeListWindow, MAX_SPORE_LIMIT, RESOLUTION_ACTIONS } from '../core/spores.js';
import { getSpore } from '../db/spores/records.js';
import { listSupersedingSporeIds } from '../db/spores/edges.js';
import { refusal, type Classifier } from '../telemetry.js';
import { searchRepairRefusal } from '../core/search-repair.js';
const str = (v: unknown, max = 192): string | null => typeof v === 'string' && v.length > 0 && v.length <= max ? v : null;
const int = (v: unknown): number | undefined => typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined;
const BAD_BODY = refusal('body is not an object', 'parse');

async function write(machine: SporeMachine, body: Record<string, unknown>, op: unknown): Promise<Response> {
  const outcome = await machine.write({ op, id: body.id ?? body.sporeId, old_spore_id: body.sporeId, new_spore_id: body.newSporeId,
    type: body.observationType, content: body.content, agent_line: body.agentLine, session_id: body.sessionId, prompt_id: body.promptId,
    tags: typeof body.tags === 'string' ? body.tags.split(',').map(tag => tag.trim()) : body.tags,
    provenance_kind: body.provenanceKind, provenance_ref: body.provenanceRef, reason: body.reason,
    expect_status: body.expectStatus, expect_revision: body.expectRevision,
    channel: body.channel, agent_id: body.agentId, created_at: body.createdAt, status: body.status,
    event_id: body.eventId, context: body.context, file_path: body.filePath, content_hash: body.contentHash, properties: body.properties, importance: body.importance },
    typeof body.id === 'string' ? body.id : undefined) as Record<string, unknown> & { classifier?: Classifier };
  if (outcome.ok === false) {
    if (op !== 'save' && outcome.error === 'spore_id not found') return Response.json({ persisted: true, resolved: false });
    return machine.refuse(refusal(String(outcome.reason ?? outcome.error), outcome.classifier ?? (outcome.error === 'stale' ? 'stale' : 'invalid_field')),
      outcome.status === undefined ? {} : { status: outcome.status, revision: outcome.revision });
  }
  if (op !== 'save') return Response.json({ persisted: true, resolved: outcome.resolved !== false, ...(outcome.duplicate ? { duplicate: true } : {}) });
  const held = await getSpore(machine.db, { projectId: machine.projectId }, String(outcome.id));
  const { authorKind: _kind, ...spore } = held ?? {};
  return Response.json({ persisted: true, spore: held === null ? null : spore, ...(outcome.duplicate ? { duplicate: true } : {}), ...(outcome.sourceKept ? { sourceKept: true } : {}) });
}

export const handleSaveSpore = sporeOperation(async (machine, request) => {
  if (request.form !== 'object') return machine.refuse(BAD_BODY);
  const body = request.fields;
  if (str(body.id) === null) return machine.refuse(refusal('id is required', 'parse'));
  return write(machine, body, 'save');
});

export const handleResolveSpore = sporeOperation(async (machine, request) => {
  if (request.form !== 'object') return machine.refuse(BAD_BODY);
  const body = request.fields;
  if (str(body.eventId) === null || str(body.sporeId) === null || !(RESOLUTION_ACTIONS as readonly unknown[]).includes(body.action)) return machine.refuse(refusal('resolution requires eventId, sporeId and a known action', 'parse'));
  return write(machine, body, body.action);
});

/**
 * One page of the Project's spores by structured filters, newest first, continued by `cursor`. A text match is a search
 * (`/api/search`), and offset paging is retired: either is refused with the request to make instead.
 */
const CURSOR_NOT_ANSWERED = refusal('cursor is not one this list answered; nothing was read. Request the first page again without a cursor', 'invalid_field');

export const handleListSpores = machineOperation(dashboardPolicies.machineSpores, async (machine, request) => {
  if (request.form !== 'object') return machine.refuse(BAD_BODY);
  const { db, projectId } = machine, body = request.fields;
  if (body.search !== undefined) {
    const unsupported = [...(str(body.agentId) === null ? [] : ['agentId']), ...(body.includeActive === false ? ['includeActive'] : [])];
    return machine.refuse(refusal(searchRepairRefusal('search', { type: 'spore', text: String(body.search), projects: [projectId],
      status: str(body.status) ?? undefined, observationType: str(body.observationType) ?? undefined, sessionId: str(body.sessionId, 384) ?? undefined,
      ...sporeListWindow({ since: int(body.since) }), unsupported }), 'invalid_field'));
  }
  if (body.offset !== undefined) return machine.refuse(refusal('offset paging is retired; nothing was read. Send the cursor the previous page answered as cursor', 'invalid_field'));
  if (body.cursor != null && str(body.cursor, 512) === null) return machine.refuse(CURSOR_NOT_ANSWERED);
  const scope = { projectId };
  const options = {
    agentId: str(body.agentId) ?? undefined,
    observationType: str(body.observationType) ?? undefined,
    status: str(body.status) ?? undefined,
    sessionId: str(body.sessionId, 384) ?? undefined,
    since: int(body.since),
    // Absent means unfiltered, matching the local reader: only an explicit
    // `false` engages the terminal-session gate.
    includeActive: body.includeActive === false ? false : undefined,
    limit: int(body.limit),
    cursor: str(body.cursor, 512) ?? undefined,
  };
  const listed = await listSporePage(db, scope, options);
  if (listed === null) return machine.refuse(CURSOR_NOT_ANSWERED);
  const { rows, ...page } = listed;
  return Response.json({ persisted: true, spores: rows, ...page, maxLimit: MAX_SPORE_LIMIT });
});

export const handleGetSpore = machineOperation(dashboardPolicies.machineSpores, async (machine, request) => {
  if (request.form !== 'object') return machine.refuse(BAD_BODY);
  const { db, projectId } = machine, body = request.fields;
  const id = str(body.id);
  if (id === null) return machine.refuse(refusal('get requires id', 'parse'));
  const scope = { projectId };
  const spore = await getSpore(db, scope, id);
  return Response.json({
    persisted: true,
    spore,
    supersededBy: spore === null ? [] : await listSupersedingSporeIds(db, scope, id),
  });
});
