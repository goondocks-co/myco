import { maskCapturedSecrets } from '@goondocks/myco-shared/secret-shapes';
import { settingsWriteRefusal } from '@goondocks/myco-shared/vocabulary';
import type { ServerEnv } from '../core/adapters.js';
import { INTERVAL_SETTING, stopDisabledRecovery } from '../core/recovery-schedule.js';
import { machineBlockFor } from '../core/machine-settings.js';
import type { CredentialContext } from '../context.js';
import type { OwnerContext } from '../context.js';
import { emptyBodyRoute } from '../auth/members.js';
import { classify, emit, failureTelemetry } from '../telemetry.js';
import { within } from '../core/recovery-inventory.js';
import { isAdmin } from '../auth/roles.js';
import { badRequest, notFound, ok, readJsonObject, resolveProjectScope } from './scope.js';
import { SecretValueError, deploymentSecretStore, type SecretDescription } from '../core/secrets.js';
import { SECRET_SLOT_NAMES } from '@goondocks/myco-shared/secret-slots';
import {
  projectSettingsEditor,
  cleanTaskDocument,
  settingsRevisions,
  DEPLOYMENT_LEAVES,
  settingsSnapshot,
  settingsWriter,
  taskOverridesMetadata,
  type SettingsRefusal,
  RETIRED_LEAVES,
  QUICK_JOBS_CHOICE_LEAVES,
} from '../core/settings.js';
import { effectiveSettings, embeddingChoices, retiredAnswer } from '../core/settings-policies.js';
import { readQuietPolicy } from '../db/learning/quiet-policy.js';
import { EMBEDDING_SELECTION_LEAVES } from '../core/embedding/policy.js';
import { DEPLOYMENT_TARGETS, type EffectiveSetting, type EmbeddingChoices, type IdleCloseDeadlines, type QuickJobs, type QuickJobsChoiceBody } from '@goondocks/myco-shared/settings-contract';
import { readQuickJobs } from '../core/completion/configured-provider.js';
import { isReasoningTier, type ReasoningTier } from '@goondocks/myco-shared/execution-profile';
import { OUTCOME_TASKS, TASK_TIERS, TASK_WORDS, type RetainedTask } from '../core/task-catalogue.js';
import { readModelCatalogs, type StoredModelCatalog } from '../core/model-catalogs.js';
import { cancelEmbeddingSwitch, embeddingSwitchStatus, estimateEmbeddingSwitch, passedOverForHealth, resumeEmbeddingSwitch, startEmbeddingSwitch, type SwitchAnswer } from '../core/embedding/switch.js';

/**
 * The Deployment Settings surface.
 *
 * Every write here goes through the one validated operation in `core/settings.ts`
 * rather than reaching the store itself — this module decides nothing about what
 * a setting means, only how it is asked for and answered.
 *
 * Any member reads the Deployment's settings, as a member's CLI does over
 * `/members/settings`; only an admin writes one, or reads or writes a credential
 * slot. The route table declares which (`routes.ts`), and the pipeline enforces it.
 */

/** The credential slots this Deployment stores, each with the one use it serves (`secret-slots.ts`). */
const SECRET_SLOTS = SECRET_SLOT_NAMES;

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

/** The time a saved backup setting waits for each follow-up operation before the schedule reconciles it. */
const RECOVERY_REARM_MS = 5_000;

/** A saved setting keeps its success response when the work that follows it fails. */
async function followUp(env: ServerEnv, kind: 'recovery_stop_deferred' | 'recovery_wake_deferred' | 'idle_close_wake_deferred' | 'publication_wake_deferred', work: () => Promise<void>): Promise<void> {
  try { await within(work, RECOVERY_REARM_MS, Date.now); }
  catch (error) { emit({ kind, ...failureTelemetry(error, env.platform.classifyError) }); }
}

async function rearmPublication(env: ServerEnv): Promise<void> {
  if (env.wake !== undefined) await followUp(env, 'publication_wake_deferred', env.wake);
}

async function rearmRecovery(env: ServerEnv): Promise<void> {
  await followUp(env, 'recovery_stop_deferred', () => stopDisabledRecovery(env, Date.now()));
  const wake = env.wake;
  if (wake !== undefined) await followUp(env, 'recovery_wake_deferred', wake);
}

/** A saved idle close wakes the catch-up, so the rebuild of session deadlines starts now rather than at the next tick. */
async function wakeForRebuild(env: ServerEnv): Promise<void> {
  const wake = env.wake;
  if (wake !== undefined) await followUp(env, 'idle_close_wake_deferred', wake);
}

const IDLE_CLOSE_LEAF = 'agent.titling_idle_close_minutes';

/** The writer for this request, judging writes against this Deployment's target. The route's admin role is asserted inside every commit by the store the pipeline hands this module. */
export function writerFor(env: ServerEnv) {
  return settingsWriter(env.db, { target: env.platform.name, rearm: async ({ leaf }) => {
    if (leaf === INTERVAL_SETTING) await rearmRecovery(env);
    else if (leaf === IDLE_CLOSE_LEAF) await wakeForRebuild(env);
  } });
}

/**
 * The longest credential this surface accepts.
 *
 * A ceiling rather than the body cap alone: provider credentials are of the order
 * of a hundred characters, and a bounded refusal is terminal where an unbounded
 * value is a large sealed row nothing can use.
 */
const MAX_SECRET_CHARS = 4096;

/** An outcome's effective tier and whether a task override supplies it, with the task's name as the catalogue declares it. */
export type TaskTierRow =
  | { task: string; name: string; tier: ReasoningTier; source: 'task' | 'task-override' }
  | { task: string; name: string; tier: null; source: 'invalid'; error: 'invalid_task_tier'; repair: 'reset-task' | 'reset-leaf'; remedy: string };

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** Every worker outcome's tier, including the task override that changes it. */
function effectiveTaskTiers(value: unknown): TaskTierRow[] {
  const overrides = value === undefined ? {} : record(value);
  return OUTCOME_TASKS.map((task) => {
    const name = TASK_WORDS[task as RetainedTask].name;
    const entry = overrides === null ? null : overrides[task];
    const tier = record(entry)?.reasoningLevel;
    if (overrides === null) {
      return { task, name, tier: null, source: 'invalid', error: 'invalid_task_tier', repair: 'reset-leaf', remedy: 'Reset task overrides to restore defaults.' };
    }
    if ((entry !== undefined && record(entry) === null) || (tier !== undefined && !isReasoningTier(tier))) {
      return { task, name, tier: null, source: 'invalid', error: 'invalid_task_tier', repair: 'reset-task', remedy: 'Correct the tier in Settings or reset the task tier.' };
    }
    return { task, name, tier: tier ?? TASK_TIERS[task]!, source: tier === undefined ? 'task' : 'task-override' };
  });
}

/** One leaf of `GET /api/settings`: what is stored, who wrote it, and the effective answer of its policy. */
export type SettingsLeafRow = {
  leaf: string;
  configured: boolean;
  value: unknown;
  updatedAt: number | null;
  updatedBy: string | null;
  retired: boolean;
  effectiveValue: unknown;
  editableValue?: unknown;
  retiredValue?: Record<string, unknown>;
  error?: 'invalid_value';
  remedy?: string;
  repair?: 'reset-leaf' | 'clean-document';
  /** Set on the idle-close leaf: the value configured, the one a rebuild is moving to, and the one learning runs on now. */
  learningDeadlines?: IdleCloseDeadlines;
} & EffectiveSetting;

/**
 * Every Deployment leaf: what is stored, and for a live leaf the effective answer of the policy its consumer acts
 * through (`core/settings-policies.ts`); the embedding picker's choices, or null where they cannot be read; and every
 * outcome's tier; and who answers quick jobs. The settings table is read once for all of it. URL secrets are redacted for non-admin readers.
 */
async function deploymentSettings(env: ServerEnv, redacted: boolean): Promise<{ leaves: SettingsLeafRow[]; taskTiers: TaskTierRow[]; embedding: EmbeddingChoices | null; quickJobs: QuickJobs }> {
  const read: ServerEnv = { ...env, db: await settingsSnapshot(env.db) };
  const stored = await settingsWriter(read.db).leaves();
  const revisions = await settingsRevisions(read.db);
  const effective = await effectiveSettings(read);
  const deadlines = await readQuietPolicy(read.db);
  const leaves = DEPLOYMENT_LEAVES.map((leaf): SettingsLeafRow => {
    const held = stored[leaf];
    const retired = RETIRED_LEAVES.has(leaf);
    const answer = effective.get(leaf) ?? retiredAnswer(held);
    const invalid = answer.state === 'invalid';
    const cleaned = leaf === 'agent.tasks' && held !== undefined ? cleanTaskDocument(held.value) : null;
    const canClean = cleaned !== null && held !== undefined && JSON.stringify(cleaned) !== JSON.stringify(held.value);
    return {
      leaf,
      configured: held !== undefined,
      value: held?.value ?? null,
      updatedAt: held?.updatedAt ?? null,
      updatedBy: held?.updatedBy ?? null,
      retired,
      ...answer,
      revision: String(revisions[leaf] ?? 0),
      effectiveValue: answer.effective,
      ...(leaf === 'agent.tasks' && held !== undefined ? taskOverridesMetadata(held.value) : {}),
      ...(invalid ? { error: 'invalid_value' as const, remedy: answer.reason ?? 'Correct this setting or reset it.' } : {}),
      ...(canClean ? { repair: 'clean-document' as const } : held?.malformed && invalid ? { repair: 'reset-leaf' as const } : {}),
      ...(leaf === IDLE_CLOSE_LEAF ? { learningDeadlines: {
        configured: answer.effective as number,
        pending: deadlines?.pendingMinutes ?? null,
        effective: deadlines?.effectiveMinutes ?? (answer.effective as number),
        rebuilding: deadlines?.state === 'building',
      } } : {}),
    };
  });
  const taskTiers = effectiveTaskTiers(stored['agent.tasks']?.value);
  const embedding = await embeddingChoices(read).catch((error: unknown) => {
    emit({ kind: 'embedding_choices_unreadable', error_class: classify(error) });
    return null;
  });
  const quickJobs = await readQuickJobs(read.db, env.wrappingKey, env.platform.name);
  if (!redacted) return { leaves, taskTiers, embedding, quickJobs };
  const redact = <T>(value: T): T => JSON.parse(JSON.stringify(value), (_key, v: unknown) => (typeof v === 'string' ? maskCapturedSecrets(withoutUrlSecrets(v)) : v)) as T;
  return redact({ leaves, taskTiers, embedding, quickJobs });
}

/** One harness's models as a machine's worker last listed them, as Settings offers them: the models, how and when. */
type SettingsModelCatalog = StoredModelCatalog;

/**
 * `GET /api/settings`: the Deployment's leaves on the dashboard, raw to an admin and redacted to every other member.
 * An admin is also answered the models each machine's worker listed lately for each harness it offers, which say
 * which providers each machine is signed in to; no other member is.
 */
export async function handleSettings(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const admin = isAdmin(ctx.member.role);
  const models: SettingsModelCatalog[] | undefined = admin ? await readModelCatalogs(env.db, ctx.now) : undefined;
  return ok({ persisted: true, ...await deploymentSettings(env, !admin), ...(models === undefined ? {} : { models }) });
}

/** Query and fragment secrets are removed while surrounding closing punctuation is retained. */
function withoutUrlTailSecrets(value: string): string {
  const query = value.search(/[?#]/);
  return query < 0 ? value : value.slice(0, query) + (value.match(/["'\])},;]+$/)?.[0] ?? '');
}

const REDACTED_URL = '[REDACTED]';

/** Userinfo is admitted only in the authority; ambiguous password and query boundaries hide the whole candidate. */
function withoutCredentialToken(token: string): string {
  const scheme = /^(?:[a-z][\w+.-]*:)?\/\//i.exec(token)?.[0] ?? '';
  const body = token.slice(scheme.length);
  const tail = body.search(/[?#]/);
  const head = tail < 0 ? body : body.slice(0, tail);
  const slash = head.indexOf('/');
  const authorityEnd = slash < 0 ? head.length : slash;
  const colon = head.indexOf(':');
  const password = colon >= 0 && colon < authorityEnd;
  const at = head.lastIndexOf('@');
  const closing = token.match(/[\])}>,;]+$/)?.[0] ?? '';
  if (scheme !== '' && /[a-z][\w+.-]*:\/\//i.test(body) && body.includes('@')) return REDACTED_URL + closing;
  if (password && tail >= 0 && body.slice(tail).includes('@')) return REDACTED_URL + closing;
  const firstAt = head.indexOf('@');
  if (at >= authorityEnd && (password || (firstAt >= 0 && firstAt < authorityEnd))) return REDACTED_URL + closing;
  if (at < 0 || at >= authorityEnd) return scheme === '' ? token : withoutUrlTailSecrets(token);
  return withoutUrlTailSecrets(scheme + body.slice(at + 1));
}

/** Quoted values retain their surrounding text; unquoted credential passwords may contain punctuation. */
function withoutUrlSecrets(value: string): string {
  const starts = /(?:[a-z][\w+.-]*:)?\/\/|[^\s"'<>()[\]{},\\/@:=]+:/gi;
  const pieces: string[] = [];
  let copied = 0;
  for (let match; (match = starts.exec(value)) !== null;) {
    const start = match.index;
    const quote = value[start - 1] === '"' || value[start - 1] === "'" ? value[start - 1] : null;
    let end = start;
    let escaped = false;
    while (end < value.length && !/\s/.test(value[end]!)) {
      const char = value[end]!;
      if (quote !== null && char === quote && !escaped) break;
      escaped = char === '\\' && !escaped;
      end += 1;
    }
    pieces.push(value.slice(copied, start), withoutCredentialToken(value.slice(start, end)));
    copied = end;
    starts.lastIndex = end;
  }
  return pieces.join('') + value.slice(copied);
}

/**
 * The same leaves to a member credential, Deployment-wide, over a member json
 * route whose body is the empty object. Every URL a string value holds, at any
 * depth and anywhere in the string, leaves without its userinfo, query and
 * fragment.
 */
export const handleMemberSettings = emptyBodyRoute(async (env: ServerEnv, ctx: CredentialContext) => {
  // The asking machine's own settings, where its member claims it: what `myco login`, `member join` and `cutover` cache.
  // Read first and apart: a Deployment leaf that cannot be described never keeps a machine from its own settings.
  const machine = await machineBlockFor(env.db, ctx.memberId, ctx.machineId, ctx);
  const deployment = await deploymentSettings(env, true).then((answer) => ({ persisted: true, ...answer })).catch((error: unknown) => {
    emit({ kind: 'member_settings_unreadable', error_class: classify(error) });
    return { persisted: true, leaves: [], taskTiers: [], embedding: null, quickJobs: null, unreadable: true };
  });
  return ok({ ...deployment, ...(machine === null ? {} : { machine }) });
});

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

type RevisionHandler<Revision> = (env: ServerEnv, ctx: OwnerContext, revision: Revision) => Promise<Response>;

function withRevision<Revision>(leaf: string | ((ctx: OwnerContext) => string), read: (text: string) => Revision | null,
  handler: RevisionHandler<Revision>, shape = ONE_REVISION): (env: ServerEnv, ctx: OwnerContext) => Promise<Response> {
  return async (env, ctx) => {
    const name = typeof leaf === 'string' ? leaf : leaf(ctx);
    const text = ctx.request.headers.get('if-match');
    if (text === null) return revisionRequired(name, shape);
    const revision = read(text);
    return revision === null ? invalidRevision(name, shape) : handler(env, ctx, revision);
  };
}

/** Settings mutation routes refuse a change that does not carry the revision the editor read. */
export const settingRevisionRoute = (leaf: string | ((ctx: OwnerContext) => string), handler: RevisionHandler<number>) =>
  withRevision(leaf, expectedSettingRevision, handler);

function expectedEmbeddingRevisions(text: string): Record<string, number> | null {
  let revisions: unknown;
  try { revisions = JSON.parse(text); } catch { return null; }
  const expected = record(revisions);
  return expected === null || EMBEDDING_SELECTION_LEAVES.some(leaf => !Number.isSafeInteger(expected[leaf]) || Number(expected[leaf]) < 0)
    ? null : expected as Record<string, number>;
}

/** Set one Deployment leaf. */
export const handleSetSetting = settingRevisionRoute(ctx => ctx.params.leaf, async (env, ctx, revision) => {
  const body = await readJsonObject(ctx.request);
  if (body === null || !('value' in body)) return malformed(ctx.params.leaf, 'body must be a JSON object carrying a value');

  const writer = writerFor(env);
  const result = typeof body.project_id === 'string'
    ? await writer.setProjectLeaf(body.project_id, ctx.params.leaf, body.value, ctx.member.id, ctx.now, revision)
    : await writer.setLeaf(ctx.params.leaf, body.value, ctx.member.id, ctx.now, revision);
  return result.applied ? ok({ applied: true }) : refused(result.refusal);
});

/** The embedding choice a request body names: a provider, and its model and endpoint where the body carries them. */
const choiceOf = (body: Record<string, unknown>) =>
  ({ provider: body.provider, ...('model' in body && body.model !== null ? { model: body.model } : {}), ...('endpoint' in body && body.endpoint !== null ? { endpoint: body.endpoint } : {}) });

/** `PUT /api/embedding`: set the embedding provider, and its model and endpoint, in one write. */
export const handleSetEmbedding = withRevision('embedding.provider', expectedEmbeddingRevisions, async (env, ctx, revisions) => {
  const body = await readJsonObject(ctx.request);
  if (body === null || !('provider' in body)) return malformed('embedding.provider', 'body must be an object carrying a provider');
  const choice = choiceOf(body);
  const result = await writerFor(env).setEmbedding(choice, ctx.member.id, ctx.now, revisions);
  return result.applied ? ok({ applied: true }) : refused(result.refusal);
}, EMBEDDING_REVISIONS);

/** A switch operation's answer: the switch as it now stands, or the refusal in this surface's shape. */
const switchAnswer = (answer: SwitchAnswer): Response => answer.applied
  ? ok({ applied: true, switch: answer.switch })
  : Response.json({ applied: false, leaf: 'embedding.model', ...answer.refusal }, { status: answer.refusal.reason === 'conflict' ? 409 : 400 });

/** `GET /api/embedding/passed-over`: the sources search by meaning passes over, each named with why, for Health. */
export async function handlePassedOverSources(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  return ok(await passedOverForHealth(env, ctx.now));
}

/** `GET /api/embedding/switch`: the switch of the embedding model under way, or null. */
export async function handleEmbeddingSwitch(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  return ok({ switch: await embeddingSwitchStatus(env, ctx.now) });
}

/**
 * `POST /api/embedding/switch`: start switching search to the provider and model the body names. The body carries
 * `confirm: true`, the answer to the confirmation the page asks for: the switch rebuilds search in the background.
 */
export async function handleStartEmbeddingSwitch(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  if (body === null || !('provider' in body)) return malformed('embedding.provider', 'body must be an object carrying a provider');
  if (body.confirm !== true) return malformed('embedding.model', 'a switch of the embedding model must be confirmed');
  const choice = choiceOf(body);
  return switchAnswer(await startEmbeddingSwitch(env, choice, ctx.member.id, ctx.now));
}

/**
 * `POST /api/embedding/switch/estimate`: what switching search to the provider and model the body names would read and
 * cost, judged as starting the switch is. The page shows it in the confirmation before the switch starts.
 */
export async function handleEstimateEmbeddingSwitch(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const body = await readJsonObject(ctx.request);
  if (body === null || !('provider' in body)) return malformed('embedding.provider', 'body must be an object carrying a provider');
  const answer = await estimateEmbeddingSwitch(env, choiceOf(body), ctx.now);
  return answer.applied ? ok({ applied: true, estimate: answer.estimate })
    : Response.json({ applied: false, leaf: 'embedding.model', ...answer.refusal }, { status: answer.refusal.reason === 'conflict' ? 409 : 400 });
}

/** `DELETE /api/embedding/switch/{switchId}`: cancel the switch; search keeps its current model. */
export async function handleCancelEmbeddingSwitch(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  return switchAnswer(await cancelEmbeddingSwitch(env, ctx.params.switchId));
}

/** `POST /api/embedding/switch/{switchId}/resume`: resume a paused switch once its model can be reached. */
export async function handleResumeEmbeddingSwitch(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  return switchAnswer(await resumeEmbeddingSwitch(env, ctx.params.switchId, ctx.now));
}

/** Clear one configured leaf so its built-in value applies. */
export const handleResetSetting = settingRevisionRoute(ctx => ctx.params.leaf, async (env, ctx, revision) => {
  const result = await writerFor(env).resetLeaf(ctx.params.leaf, ctx.member.id, ctx.now, revision);
  return result.applied ? ok({ applied: true }) : refused(result.refusal);
});

const QUICK_JOBS_REVISIONS = `an object of every quick-jobs revision, such as {${QUICK_JOBS_CHOICE_LEAVES.map(leaf => `"${leaf}":0`).join(',')}}`;

function expectedQuickJobsRevisions(text: string): Record<string, number> | null {
  let revisions: unknown;
  try { revisions = JSON.parse(text); } catch { return null; }
  const expected = record(revisions);
  return expected === null || QUICK_JOBS_CHOICE_LEAVES.some(leaf => !Number.isSafeInteger(expected[leaf]) || Number(expected[leaf]) < 0)
    ? null : expected as Record<string, number>;
}

/** A quick-jobs choice as its body names it, or null where the body names none. */
function quickJobsChoice(body: Record<string, unknown>): QuickJobsChoiceBody | null {
  const keys = Object.keys(body);
  if (keys.length !== 1) return null;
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
export const handleChooseQuickJobs = withRevision(QUICK_JOBS_CHOICE_LEAVES[0], expectedQuickJobsRevisions, async (env, ctx, revisions) => {
  const body = await readJsonObject(ctx.request);
  const choice = body === null ? null : quickJobsChoice(body);
  if (choice === null) {
    return malformed(QUICK_JOBS_CHOICE_LEAVES[0], 'body must carry a provider id, an address with its model, or a provider of null for this server\'s own answerer');
  }
  const result = await writerFor(env).chooseQuickJobs(choice, ctx.member.id, ctx.now, revisions);
  return result.applied ? ok({ applied: true }) : refused(result.refusal);
}, QUICK_JOBS_REVISIONS);

/** Remove task override entries and fields that no longer have a Deployment consumer. */
export const handleRepairTaskDocument = settingRevisionRoute('agent.tasks', async (env, ctx, revision) => {
  const body = await readJsonObject(ctx.request);
  if (body === null || Object.keys(body).length !== 0) return malformed('agent.tasks', 'body must be an empty JSON object');
  const result = await writerFor(env).repairTaskDocument(ctx.member.id, ctx.now, revision);
  return result.applied ? ok({ applied: true }) : refused(result.refusal);
});

/** Change one task tier while preserving the live task overrides document. */
export const handleSetTaskTier = settingRevisionRoute('agent.tasks', async (env, ctx, revision) => {
  const body = await readJsonObject(ctx.request);
  if (body === null || typeof body.task !== 'string' || !('tier' in body) || !(body.tier === null || typeof body.tier === 'string')) {
    return malformed('agent.tasks', 'body must carry a task and a tier or null');
  }
  const result = await writerFor(env).setTaskTier(body.task, body.tier as ReasoningTier | null, ctx.member.id, ctx.now, revision);
  return result.applied ? ok({ applied: true }) : refused(result.refusal);
});

/** Every capability's effective admission for this Project, including defaults. */
export async function handleProjectCapabilities(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  return ok(await projectSettingsEditor(env.db, ctx.params.projectId));
}

/** Admit or withdraw one capability for one Project. */
export const handleSetProjectCapability = settingRevisionRoute(ctx => `project.${ctx.params.capability}`, async (env, ctx, revision) => {
  const scope = await resolveProjectScope(env.db, ctx.member, ctx.params.projectId);
  if (scope === null) return notFound();
  const body = await readJsonObject(ctx.request);
  if (body === null || typeof body.enabled !== 'boolean') return malformed(`project.${ctx.params.capability}`, 'body must carry a boolean `enabled`');

  const result = await writerFor(env)
    .setCapability(ctx.params.projectId, ctx.params.capability, body.enabled, ctx.member.id, ctx.now, revision);
  return result.applied ? ok({ applied: true }) : refused(result.refusal);
});

/**
 * What is configured, never what it is.
 *
 * The list is the fixed slot set rather than whatever happens to be stored, so a
 * surface renders the same rows on a fresh Deployment as on a configured one and
 * an absent credential is visibly absent rather than missing from the response.
 */
export async function handleSecrets(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  const store = deploymentSecretStore(env.db, env.wrappingKey);
  const described = await Promise.all(SECRET_SLOTS.map(async (name) => ({ name, ...(await store.describe(name)) })));
  return ok({ secrets: described });
}

/**
 * Store a provider credential. The value is written and never returned.
 *
 * A member session is the whole authorization. The risks that matter are answered
 * in structure: the stored value is write-only and masked, a credentialed
 * provider's key travels only to its provider's own fixed endpoint, and every
 * write records its actor.
 */
export async function handleSetSecret(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  if (!(SECRET_SLOTS as readonly string[]).includes(ctx.params.name)) return notFound();
  const body = await readJsonObject(ctx.request);
  const slot = `secret.${ctx.params.name}`;
  if (body === null || typeof body.value !== 'string' || body.value.length === 0) return malformed(slot, 'body must carry a non-empty string `value`');
  if (body.value.length > MAX_SECRET_CHARS) return malformed(slot, `value must be at most ${MAX_SECRET_CHARS} characters`);

  try {
    await deploymentSecretStore(env.db, env.wrappingKey).put(ctx.params.name, body.value, ctx.member.id, ctx.now);
  } catch (error) {
    if (error instanceof SecretValueError) return malformed(slot, error.reason);
    throw error;
  }
  await rearmPublication(env);
  // The answer is the description, so a caller that just wrote a value learns only
  // what every other reader may learn about it.
  const description: SecretDescription = await deploymentSecretStore(env.db, env.wrappingKey).describe(ctx.params.name);
  return ok({ name: ctx.params.name, ...description });
}

/**
 * Remove a stored provider credential.
 *
 * Gated with the write. Removal is the quieter half of the same authority: it
 * silences Deployment intelligence, and a member who can do it unauthenticated can
 * do it repeatedly.
 */
export async function handleDeleteSecret(env: ServerEnv, ctx: OwnerContext): Promise<Response> {
  if (!(SECRET_SLOTS as readonly string[]).includes(ctx.params.name)) return notFound();
  const result = await deploymentSecretStore(env.db, env.wrappingKey).delete(ctx.params.name, ctx.member.id, ctx.now);
  await rearmPublication(env);
  return ok(result);
}

