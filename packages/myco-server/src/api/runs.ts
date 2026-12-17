import { PROJECT_CAPABILITIES } from '../core/settings.js';
import { STALE_CREDENTIAL_REFUSAL } from '../core/harness.js';
import { deploymentSummary, runControl } from '../auth/operation-handler.js';
/**
 * The calls a run makes to drive itself, and the agents runs go by. A run claims, advances, reports and ends the one run
 * its credential was admitted for: these handlers decode what it asks and present what came of it. The run, its Project
 * and its attempt are the decision's, and `core/run-controls.ts` acts on them.
 */
import type { ServerEnv } from '../core/adapters.js';
import type { OwnerContext } from '../context.js';
import { RUN_UPDATE_COLUMNS } from '../db/runs/lifecycle.js';
import { upsertAgent } from '../db/runs/state.js';
import { refusal } from '../telemetry.js';
import { badRequest, ok } from './scope.js';

import { RUN_UPDATE_FIELDS, decodeRunUpdate, readRunFields } from './run-fields.js';

/** Claim the run its dispatch recorded. A claim names the capability its task needs or declares capture-driven work. */
export const handleClaimRun = runControl('claim', (fields, _run, now) => {
  const { id, agentId, task, capability, captureDriven, maxAgeSeconds, instruction, startedAt, harness, provider, model, runContext } = readRunFields(fields, '/runs/claim');
  // The claim guards the run id alone; a field that once named an age floor is refused rather than ignored.
  if (maxAgeSeconds !== undefined) return refusal('claim takes no maxAgeSeconds', 'parse');
  // An instruction is the Deployment's own, written at dispatch; no runtime sends one.
  if (instruction != null) return refusal('a claim carries no instruction: the Deployment writes a run\'s instruction when it dispatches it', 'field_retired');
  const declared = capability === undefined ? captureDriven : (PROJECT_CAPABILITIES as readonly unknown[]).includes(capability);
  if (id === null || agentId === null || task === null || !declared
    || harness === undefined || provider === undefined || model === undefined || runContext === undefined) {
    return refusal('claim requires an id, agentId and task each an identifier, either a known capability or captureDriven, and a runContext that is a JSON object', 'parse');
  }
  return { harness, provider, model, startedAt: startedAt ?? now };
}, (outcome, { id }) => {
  if (outcome.claimed) return { persisted: true, claimed: true, runId: id };
  // A capability the Project does not hold and a provider nobody configured are settled answers, not contention: each
  // says what to supply, and a caller retrying would never see it clear.
  if (outcome.notAdmitted !== undefined) return { persisted: true, claimed: false, notAdmitted: outcome.notAdmitted };
  if (outcome.noProvider === true) return { persisted: true, claimed: false, noProvider: true };
  return { persisted: true, claimed: false, running: outcome.running };
});

/**
 * Register the agent identity this Deployment runs under.
 *
 * `agents` is a Deployment definition, not Project data — one agent configuration
 * serves every Project the Deployment holds — so it is declared by the owner
 * rather than by the member that dispatches a run. An unregistered agent leaves
 * the run control plane with no identity to reference, and every claim fails a
 * foreign key — which a caller sees as a retryable 503 for a condition that
 * never clears.
 *
 * Idempotent: the installer and a later settings change both run the same write.
 */
export async function handleRegisterAgent(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const id = ctx.params.agentId;
  let body: unknown;
  try {
    body = await ctx.request.json();
  } catch {
    return badRequest('body is not json');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return badRequest('body is not an object');
  const fields = body as Record<string, unknown>;
  const name = typeof fields.name === 'string' && fields.name.length > 0 && fields.name.length <= 192 ? fields.name : null;
  if (name === null) return badRequest('name is required');
  const optional = (key: string): string | null | undefined => {
    const v = fields[key];
    if (v === undefined || v === null) return null;
    return typeof v === 'string' && v.length <= 4096 ? v : undefined;
  };
  const provider = optional('provider');
  const model = optional('model');
  if (provider === undefined || model === undefined) return badRequest('provider and model must be strings');

  await upsertAgent(env.db, { id, name, provider, model, enabled: fields.enabled !== false }, ctx.now);
  return ok({ registered: true, id });
}

/** Every agent identity this Deployment holds. */
export const handleAgents = deploymentSummary('agents', () => undefined, agents => ok({ agents }));

/**
 * Apply a partial update to the run.
 *
 * A column outside `RUN_UPDATE_COLUMNS` is a refusal rather than a silent
 * ignore: a caller that believes it moved a run to another Project must be told
 * it did not, and an ignored field reads exactly like an applied one.
 */
export const handleUpdateRun = runControl('update', (fields, run) => {
  const { runId, update, refusalId } = readRunFields(fields, '/runs/update');
  if (refusalId === undefined || runId === null || update === null) return refusal('update requires runId and an update object', 'parse');
  const beyond = (columns: readonly string[]) => Object.keys(update).filter(key => !columns.includes(key)).sort();
  const rejected = beyond(RUN_UPDATE_COLUMNS);
  if (rejected.length > 0) return refusal(`update names columns it may not set: ${rejected.join(', ')}`, 'refused');
  const retired = beyond(Object.keys(RUN_UPDATE_FIELDS));
  if (retired.length > 0) return refusal(`update names columns no runtime sets in 2.0: ${retired.join(', ')}`, 'field_retired');
  const decoded = decodeRunUpdate(update, run.harness);
  return decoded === null
    ? refusal('update holds a value outside its column\'s shape: an error is text, usage and cost data are JSON objects, a cost source an identifier, and the rest numbers', 'invalid_field')
    : { refusalId, update: decoded };
}, result => 'stale' in result ? refusal(STALE_CREDENTIAL_REFUSAL, 'refused') : { persisted: true, ...result });

/** Record the report the run closes on. */
export const handleWriteReport = runControl('report', fields => {
  const { runId, agentId, action, summary, details, audit } = readRunFields(fields, '/runs/report');
  if (runId === null || agentId === null || action === null || summary === null || details === undefined) {
    return refusal('a report requires a runId, agentId and action each an identifier, and a summary within bounds', 'parse');
  }
  return { agentId, action, summary, details, audit };
}, outcome => outcome.recorded
  ? { persisted: true, recorded: true, ...(outcome.auditError === null ? {} : { auditError: outcome.auditError }) }
  : refusal(outcome.reason === 'unaccepted' ? outcome.error : 'report names a run this Project does not hold, or an agent this Deployment does not know', 'parse'));

/** Advance the index of the run's Project by one step. */
export const handleEmbeddingStep = runControl('embedding-step',
  fields => readRunFields(fields, '/runs/embedding-step').runId === null ? refusal('embedding step requires runId', 'parse') : {},
  step => step === null ? { persisted: true, held: false } : { persisted: true, held: true, ...step });
