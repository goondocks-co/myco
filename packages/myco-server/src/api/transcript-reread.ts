/**
 * An owner's request to read stored transcripts again, after a parser fix.
 *
 * `POST /api/transcripts/reread` with `{ agent }` rereads every transcript that
 * agent's parser reads; with `{ projectId, sessionId }`, one session's, in a
 * Project the owner can see (an unknown Project answers 404). It answers 202
 * with a job the tick walks in pages, and `GET /api/transcripts/reread/{id}`
 * reports its progress. The parse itself runs in the tick under its ordinary
 * budget, not in this request.
 */
import { administerServer, deploymentOperation } from '../auth/operation-handler.js';
import { REREAD_SESSION_DELETED } from '../db/documents/reread.js';
import { refused } from '../db/index.js';
import { parserFor } from '../ingest/parsers/registry.js';
import { badRequest, notFound, ok } from './scope.js';

const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export const handleRereadTranscripts = deploymentOperation('reread', ({ form, fields: { agent, sessionId } }, target) => {
  if (form !== 'object') return badRequest('the body must be a JSON object');
  if (agent !== undefined) {
    return typeof agent === 'string' && parserFor(agent) !== null ? { agent } : badRequest('choose an agent whose transcripts this server can read');
  }
  return target === 'project' && typeof sessionId === 'string' && SESSION_ID.test(sessionId) ? { sessionId } : badRequest('name an agent, or a projectId and a sessionId');
}, job => Response.json({ job }, { status: 202 }), {
  refuse(error) {
    if (refused(error, REREAD_SESSION_DELETED)) return notFound();
    throw error;
  },
});

export const handleRereadJob = administerServer('rereadJob', ({ params }) => params.jobId, job => job === null ? notFound() : ok({ job }));
