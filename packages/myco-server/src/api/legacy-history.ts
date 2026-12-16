import { sessionsWithTranscript } from '../read/transcript.js';
import {
  sessions_sessionsWithImportedPrompts as sessionsWithImportedPrompts,
} from '../read/catalog/sessions.js';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { machineOperation } from '../auth/operation-handler.js';
import { LEGACY_HISTORY_MAX_EVENTS, LEGACY_IMPORT_ADAPTER } from '@goondocks/myco-shared/member-protocol';
import { importedLegacyHistory, importedLegacyRows, legacyDestinationState } from '../read/legacy-history.js';
import { refusal } from '../telemetry.js';

/** Confirm source records using their stored Project, authorship and machine provenance. */
export const handleLegacyHistory = machineOperation(dashboardPolicies.machineMemory, async ({ db, projectId, machineId, memberId, refuse }, body) => {
  const object = body.form === 'object' ? body.fields : {};
  const groups = object.eventGroups;
  const recordIds = object.recordIds ?? [];
  const sporeIds = object.sporeIds ?? [];
  const lineageIds = object.lineageIds ?? [];
  const sessions = object.sessions ?? [];
  const ids = (value: unknown): value is string[] => Array.isArray(value) && value.length <= LEGACY_HISTORY_MAX_EVENTS
    && value.every(id => typeof id === 'string' && id.length > 0 && id.length <= 384);
  if (!Array.isArray(groups) || groups.length > LEGACY_HISTORY_MAX_EVENTS
    || !groups.every((group): group is string[] => ids(group) && group.length > 0 && group.every(id => /^[0-9a-f-]{36}$/.test(id)))
    || !ids(recordIds) || !recordIds.every(id => /^[0-9a-f-]{36}$/.test(id)) || !ids(sporeIds) || !ids(lineageIds)
    || !ids(sessions) || (object.projectState !== undefined && object.projectState !== true)
    || (groups.flat().length + recordIds.length + sporeIds.length + lineageIds.length + sessions.length === 0 && object.projectState !== true)
    || groups.flat().length + recordIds.length + sporeIds.length + lineageIds.length + sessions.length > LEGACY_HISTORY_MAX_EVENTS) {
    return refuse(refusal('source completion identities must be bounded', 'parse'));
  }
  const held = await importedLegacyHistory(db, projectId, machineId, groups.flat());
  const records = await importedLegacyHistory(db, projectId, machineId, recordIds, false);
  const rows = await importedLegacyRows(db, projectId, memberId, machineId, sporeIds, lineageIds);
  const confirmed = groups.every(group => group.some(id => held.has(id)))
    && recordIds.every(id => records.has(id)) && sporeIds.every(id => rows.sporeIds.has(id)) && lineageIds.every(id => rows.lineageIds.has(id));
  const sources = object.sessions === undefined ? {} : { sources: {
    withTranscript: [...await sessionsWithTranscript(db, { projectId }, sessions, { machineId, nonEmpty: true })].sort(),
    vaultSourced: [...await sessionsWithImportedPrompts(db, { projectId }, sessions, LEGACY_IMPORT_ADAPTER)].sort(),
  } };
  return Response.json({ persisted: true, confirmed, ...sources,
    ...(object.projectState === true ? { projectState: await legacyDestinationState(db, projectId) } : {}), ...(confirmed ? { eventIds: [...held].sort(),
    ...(object.recordIds === undefined ? {} : { recordIds: [...records].sort() }),
    ...(object.sporeIds === undefined ? {} : { sporeIds: [...rows.sporeIds].sort() }),
    ...(object.lineageIds === undefined ? {} : { lineageIds: [...rows.lineageIds].sort() }) } : {}) });
});
