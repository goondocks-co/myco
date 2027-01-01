import { settingsWriteRefusal } from '@goondocks/myco-shared/vocabulary';
import { dashboardPolicies } from '../auth/http-authorization.js';
import { administerReset, administerSecrets, administerSettings, credentialOperation, deploymentOperation, deploymentSummary, projectCommand, projectRead, type ServerQuery } from '../auth/operation-handler.js';
import { record } from '../core/deployment-settings.js';
import { emptyBody } from '../auth/members.js';
import { notFound, ok } from './scope.js';
import { isSecretSlotName } from '@goondocks/myco-shared/secret-slots';
import { projectSettingsEditor, type EmbeddingChoice, type SettingsRefusal, type SettingsResult, QUICK_JOBS_CHOICE_LEAVES } from '../core/settings.js';
import { EMBEDDING_SELECTION_LEAVES } from '../core/embedding/policy.js';
import type { QuickJobsChoiceBody } from '@goondocks/myco-shared/settings-contract';
import type { ReasoningTier } from '@goondocks/myco-shared/execution-profile';
import type { SwitchAnswer } from '../core/embedding/switch.js';

/**
 * The Deployment Settings surface.
 *
 * Every write here goes through the one validated operation in `core/settings.ts`
 * rather than reaching the store itself — this module decides nothing about what
 * a setting means, only how it is asked for and answered.
 *
 * Only an administrator reads or writes the Deployment's settings and its
 * credential slots. `/members/settings` answers any member with their machine's
 * own settings, and an administrator with the Deployment's as well. The route
 * table declares which (`routes.ts`), and the pipeline enforces it.
 */

const refusalStatus = (r: SettingsRefusal): number => (r.reason === 'unauthorized' ? 403 : r.reason === 'conflict' ? 409 : 400);

/**
 * One refusal shape for this surface.
 *
 * A body fault and a leaf fault both answer 400, so both answer in the same shape:
 * a client keying on `applied` sees every refusal, rather than one kind through
 * `applied` and another through `error`.
 */
const refused = (r: SettingsRefusal): Response => Response.json({ applied: false, ...r }, { status: refusalStatus(r) });

/** A malformed request, in the same shape as every other refusal here. */
const malformed = (leaf: string, reason: string): Response =>
  Response.json({ applied: false, reason: settingsWriteRefusal.key.malformed, leaf, detail: reason }, { status: 400 });

/**
 * The longest credential this surface accepts.
 *
 * A ceiling rather than the body cap alone: provider credentials are of the order
 * of a hundred characters, and a bounded refusal is terminal where an unbounded
 * value is a large sealed row nothing can use.
 */
const MAX_SECRET_CHARS = 4096;

/** `GET /api/settings`: the Deployment's leaves on the dashboard, as `deploymentSummaries.settings` lets this member see them. */
export const handleSettings = deploymentSummary('settings', () => undefined, settings => ok({ persisted: true, ...settings }));

/**
 * The asking machine's own settings, where its member claims it, over a member
 * json route whose body is the empty object: what `myco login`, `member join`
 * and `cutover` cache. An administrator's credential is also answered the same
 * leaves, Deployment-wide. Every URL a string value holds, at any depth and anywhere in the
 * string, leaves without its userinfo, query and fragment.
 */
export const handleMemberSettings = credentialOperation('settings', emptyBody,
  ({ machine, deployment, ...answer }) => ok({ persisted: true, ...answer, ...deployment, ...(machine === null ? {} : { machine }) }));

/** Setup's answer on automatic server updates, yes or no, from the operator machine that just bound itself; an administrator's only. */
export const handleEnableServerUpdates = credentialOperation('enableServerUpdates', body => {
  const keys = body.form === 'object' ? Object.keys(body.fields) : [];
  if (body.form === 'object' && (keys.length === 2 || (keys.length === 3 && body.fields.automatic === false))) {
    const { proof, revision } = body.fields;
    if (typeof proof === 'string' && proof.length === 36 && typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0)
      return { proof, revision, automatic: body.fields.automatic !== false };
  }
  return Response.json({ persisted: false, code: 'invalid_request', reason: 'Expected the setup proof and the settings revision.' });
}, result => 'refused' in result
  ? Response.json({ persisted: false, code: result.refused, reason: 'Your answer on automatic server updates was not saved.',
    // The proof is spent on the revision it names, so the same request can never succeed: an administrator changes the setting instead.
    ...('refusal' in result && result.refusal !== undefined ? { refusal: { ...result.refusal, next: 'Change automatic server updates in the dashboard. Nothing was saved.' } } : {}) })
  : ok({ persisted: true, enabled: result.enabled }));

/** The folders a machine's member answered at its own sign-in; an empty list is an answer. */
export const handleSetCaptureFolders = credentialOperation('setCaptureFolders', body =>
  body.form === 'object' && Object.keys(body.fields).length === 1 && Array.isArray(body.fields.folders) ? body.fields.folders
    : Response.json({ persisted: false, code: 'invalid_request', reason: 'Expected the list of folders.' }),
written => written.applied ? ok({ persisted: true })
  : Response.json({ persisted: false, code: written.reason === 'invalid_value' ? 'invalid_request' : 'unauthorized', reason: written.detail ?? 'This machine’s settings are not this member’s to change.' }));

/** The revision the editor read, supplied as an If-Match header; null where it does not read as one. */
function expectedSettingRevision(text: string): number | null {
  if (!/^(0|[1-9][0-9]*)$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) ? value : null;
}

const REVISION_SOURCE = 'GET /api/settings, or GET /api/projects/{projectId}/capabilities for a Project setting';

/** What a route's If-Match holds: one leaf's revision, and a route that takes more names its own shape. */
const ONE_REVISION = 'the leaf\'s current revision, a whole number';
const EMBEDDING_REVISIONS = `an object of the three embedding revisions, such as {${EMBEDDING_SELECTION_LEAVES.map(leaf => `"${leaf}":0`).join(',')}}`;

const invalidRevision = (leaf: string, shape: string) => malformed(leaf, `Invalid If-Match; send ${shape}, from ${REVISION_SOURCE}; nothing was saved`);

/** A settings write that names no revision: nothing is saved, and the answer says what to read and resend. */
const revisionRequired = (leaf: string, shape: string): Response => Response.json({
  applied: false, reason: settingsWriteRefusal.key.revision_required, leaf,
  detail: `Every settings change carries the revision it was made against; nothing was saved. Read it from ${REVISION_SOURCE}, then repeat this request with an If-Match header holding ${shape}.`,
}, { status: 428 });

/** The revision a request was made against, or the answer that says how to send one. */
function revisionOf<Revision>(leaf: string, text: string | null | undefined, read: (text: string) => Revision | null, shape: string): Revision | Response {
  if (text == null) return revisionRequired(leaf, shape);
  return read(text) ?? invalidRevision(leaf, shape);
}

/** The revision a change to one leaf was made against, or the refusal of a change that does not carry it. */
export const leafRevision = (leaf: string, ifMatch: string | null | undefined) => revisionOf(leaf, ifMatch, expectedSettingRevision, ONE_REVISION);

const settingsAnswer = (result: SettingsResult): Response => result.applied ? ok({ applied: true }) : refused(result.refusal);

/** One revision for each of several leaves written together. */
const revisionsOf = (leaves: readonly string[]) => (text: string): Record<string, number> | null => {
  let revisions: unknown;
  try { revisions = JSON.parse(text); } catch { return null; }
  const expected = record(revisions);
  return expected === null || leaves.some(leaf => !Number.isSafeInteger(expected[leaf]) || Number(expected[leaf]) < 0)
    ? null : expected as Record<string, number>;
};

/** Set one leaf, of the Project the body names or of the Deployment. */
export const handleSetSetting = deploymentOperation('setLeaf', request => {
  const { params: { leaf }, fields } = request;
  const revision = leafRevision(leaf, request.ifMatch);
  if (revision instanceof Response) return revision;
  return 'value' in fields ? { leaf, value: fields.value, revision } : malformed(leaf, 'body must be a JSON object carrying a value');
}, settingsAnswer);

/** The embedding choice a request body names: a provider, and its model and endpoint where the body carries them. */
const choiceOf = ({ fields }: Pick<ServerQuery, 'fields'>): EmbeddingChoice | Response => !('provider' in fields)
  ? malformed('embedding.provider', 'body must be an object carrying a provider')
  : { provider: fields.provider, ...(fields.model == null ? {} : { model: fields.model }), ...(fields.endpoint == null ? {} : { endpoint: fields.endpoint }) };

/** `PUT /api/embedding`: set the embedding provider, and its model and endpoint, in one write. */
export const handleSetEmbedding = administerSettings('setEmbedding', request => {
  const revisions = revisionOf('embedding.provider', request.ifMatch, revisionsOf(EMBEDDING_SELECTION_LEAVES), EMBEDDING_REVISIONS);
  if (revisions instanceof Response) return revisions;
  const choice = choiceOf(request);
  return choice instanceof Response ? choice : { choice, revisions };
}, settingsAnswer);

/** A refused switch operation, in this surface's shape. */
const switchRefused = (refusal: Extract<SwitchAnswer, { applied: false }>['refusal']): Response =>
  Response.json({ applied: false, leaf: 'embedding.model', ...refusal }, { status: refusal.reason === 'conflict' ? 409 : 400 });

/** A switch operation's answer: the switch as it now stands, or its refusal. */
const switchAnswer = (answer: SwitchAnswer): Response => answer.applied ? ok({ applied: true, switch: answer.switch }) : switchRefused(answer.refusal);

/** `GET /api/embedding/passed-over`: the sources search by meaning passes over, each named with why, for Health. */
export const handlePassedOverSources = deploymentSummary('passedOver', () => undefined);

/** `GET /api/embedding/switch`: the switch of the embedding model under way, or null. */
export const handleEmbeddingSwitch = deploymentSummary('embeddingSwitch', () => undefined, standing => ok({ switch: standing }));

/**
 * `POST /api/embedding/switch`: start switching search to the provider and model the body names. The body carries
 * `confirm: true`, the answer to the confirmation the page asks for: the switch rebuilds search in the background.
 */
export const handleStartEmbeddingSwitch = administerSettings('startSwitch', request => {
  const choice = choiceOf(request);
  if (choice instanceof Response) return choice;
  return request.fields.confirm === true ? { choice } : malformed('embedding.model', 'a switch of the embedding model must be confirmed');
}, switchAnswer);

/**
 * `POST /api/embedding/switch/estimate`: what switching search to the provider and model the body names would read and
 * cost, judged as starting the switch is. The page shows it in the confirmation before the switch starts.
 */
export const handleEstimateEmbeddingSwitch = administerSettings('estimateSwitch', request => {
  const choice = choiceOf(request);
  return choice instanceof Response ? choice : { choice };
}, answer => answer.applied ? ok({ applied: true, estimate: answer.estimate }) : switchRefused(answer.refusal));

/** `DELETE /api/embedding/switch/{switchId}`: cancel the switch; search keeps its current model. */
export const handleCancelEmbeddingSwitch = administerSettings('cancelSwitch', ({ params }) => ({ id: params.switchId }), switchAnswer);

/** `POST /api/embedding/switch/{switchId}/resume`: resume a paused switch once its model can be reached. */
export const handleResumeEmbeddingSwitch = administerSettings('resumeSwitch', ({ params }) => ({ id: params.switchId }), switchAnswer);

/** Clear one configured leaf so its built-in value applies. */
export const handleResetSetting = administerReset('resetLeaf', request => {
  const { leaf } = request.params;
  const revision = leafRevision(leaf, request.ifMatch);
  return revision instanceof Response ? revision : { leaf, revision };
}, settingsAnswer);

const QUICK_JOBS_REVISIONS = `an object of every quick-jobs revision, such as {${QUICK_JOBS_CHOICE_LEAVES.map(leaf => `"${leaf}":0`).join(',')}}`;

/** A quick-jobs choice as its body names it, or null where the body names none. */
function quickJobsChoice({ fields: body }: Pick<ServerQuery, 'fields'>): QuickJobsChoiceBody | null {
  if (Object.keys(body).length !== 1) return null;
  if ('provider' in body) return body.provider === null || typeof body.provider === 'string' ? { provider: body.provider } as QuickJobsChoiceBody : null;
  const address = record(body.address);
  return address !== null && typeof address.base_url === 'string' && typeof address.model === 'string'
    ? { address: { base_url: address.base_url, model: address.model } } : null;
}

/**
 * `PUT /api/quick-jobs/answerer`: choose who answers quick jobs in one write, checked against every quick-jobs leaf's
 * revision. `{ provider: "<id>" }` stores a bundled provider; `{ address: { base_url, model } }` stores an address and
 * its model; `{ provider: null }` returns quick jobs to this server's own answerer. Each removes what the others store.
 */
export const handleChooseQuickJobs = administerSettings('chooseQuickJobs', request => {
  const revisions = revisionOf(QUICK_JOBS_CHOICE_LEAVES[0], request.ifMatch, revisionsOf(QUICK_JOBS_CHOICE_LEAVES), QUICK_JOBS_REVISIONS);
  if (revisions instanceof Response) return revisions;
  const choice = quickJobsChoice(request);
  return choice === null
    ? malformed(QUICK_JOBS_CHOICE_LEAVES[0], 'body must carry a provider id, an address with its model, or a provider of null for this server\'s own answerer')
    : { choice, revisions };
}, settingsAnswer);

/** Remove task override entries and fields that no longer have a Deployment consumer. */
export const handleRepairTaskDocument = administerSettings('repairTasks', ({ form, fields, ifMatch }) => {
  const revision = leafRevision('agent.tasks', ifMatch);
  if (revision instanceof Response) return revision;
  return form !== 'object' || Object.keys(fields).length !== 0 ? malformed('agent.tasks', 'body must be an empty JSON object') : { revision };
}, settingsAnswer);

/** Change one task tier while preserving the live task overrides document. */
export const handleSetTaskTier = administerSettings('setTaskTier', ({ fields: { task, tier }, ifMatch }) => {
  const revision = leafRevision('agent.tasks', ifMatch);
  if (revision instanceof Response) return revision;
  return typeof task !== 'string' || !(tier === null || typeof tier === 'string')
    ? malformed('agent.tasks', 'body must carry a task and a tier or null') : { task, tier: tier as ReasoningTier | null, revision };
}, settingsAnswer);

/** Every capability's effective admission for this Project, including defaults. */
export const handleProjectCapabilities = projectRead(dashboardPolicies.processed, () => undefined,
  ({ db, key }) => () => projectSettingsEditor(db, key.projectId));

/** Admit or withdraw one capability for one Project. */
export const handleSetProjectCapability = projectCommand('setCapability', request => {
  const { params: { capability }, fields: { enabled } } = request;
  const revision = leafRevision(`project.${capability}`, request.ifMatch);
  if (revision instanceof Response) return revision;
  return typeof enabled === 'boolean' ? { capability, enabled, revision } : malformed(`project.${capability}`, 'body must carry a boolean `enabled`');
}, settingsAnswer);

/** What is configured, never what it is. */
export const handleSecrets = administerSecrets('secrets', () => undefined, secrets => ok({ secrets }));

/** Store a provider credential. The answer is its description, what every other reader may learn about it. */
export const handleSetSecret = administerSecrets('storeSecret', ({ params: { name }, fields: { value } }) => {
  if (!isSecretSlotName(name)) return notFound();
  if (typeof value !== 'string' || value.length === 0) return malformed(`secret.${name}`, 'body must carry a non-empty string `value`');
  return value.length > MAX_SECRET_CHARS ? malformed(`secret.${name}`, `value must be at most ${MAX_SECRET_CHARS} characters`) : { name, value };
}, stored => stored.refused !== undefined ? malformed(`secret.${stored.name}`, stored.refused) : ok(stored));

/** Remove a stored provider credential, under the same authority as storing one: removal silences what reads it. */
export const handleDeleteSecret = administerSecrets('deleteSecret', ({ params: { name } }) => isSecretSlotName(name) ? { name } : notFound(),
  result => 'refused' in result ? malformed(`secret.${result.name}`, result.refused) : ok(result));
