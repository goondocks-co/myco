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
import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { REREAD_SESSION_DELETED, requestReread, rereadJob, type RereadJob, type RereadSelector } from '../db/documents/reread.js';
import { refused } from '../db/index.js';
import { parserFor } from '../ingest/parsers/registry.js';
import { emit } from '../telemetry.js';
import { badRequest, notFound, ok, readJsonObject, resolveProjectScope } from './scope.js';

const ID = /^[A-Za-z0-9._:-]{1,128}$/;

function selectorOf(body: Record<string, unknown> | null): RereadSelector | string {
  if (body === null) return 'the body must be a JSON object';
  const { agent, projectId, sessionId } = body;
  if (agent !== undefined) {
    if (projectId !== undefined || sessionId !== undefined) return 'name an agent, or a project and a session, not both';
    if (typeof agent !== 'string' || parserFor(agent) === null) return 'choose an agent whose transcripts this server can read';
    return { agent };
  }
  if (typeof projectId !== 'string' || !ID.test(projectId) || typeof sessionId !== 'string' || !ID.test(sessionId)) {
    return 'name an agent, or a projectId and a sessionId';
  }
  return { projectId, sessionId };
}

export async function handleRereadTranscripts(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const selector = selectorOf(await readJsonObject(ctx.request));
  if (typeof selector === 'string') return badRequest(selector);
  // A session is named inside a Project, and the Project is resolved as every project-scoped owner route resolves it.
  if ('projectId' in selector) {
    const scope = await resolveProjectScope(env.db, ctx.member, selector.projectId);
    if (scope === null) return notFound();
    selector.projectId = scope.projectId;
  }
  let job;
  try { job = await requestReread(env.db, selector, ctx.member.id, ctx.now); }
  catch (error) {
    if (refused(error, REREAD_SESSION_DELETED)) return notFound();
    throw error;
  }
  emit({ kind: 'transcripts_reread_requested', actor: ctx.member.id, job: job.id });
  try { await env.wake?.(); } catch { /* the clock's floor still wakes the Deployment */ }
  return Response.json(rereadBody(job), { status: 202 });
}

const rereadBody = (job: RereadJob) => ({ job });

export async function handleRereadJob(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const job = await rereadJob(env.db, ctx.params.jobId ?? '');
  return job === null ? notFound() : ok(rereadBody(job));
}
