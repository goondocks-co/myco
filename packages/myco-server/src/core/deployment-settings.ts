import { maskCapturedSecrets } from '@goondocks/myco-shared/secret-shapes';
import { isReasoningTier, type ReasoningTier } from '@goondocks/myco-shared/execution-profile';
import type { EffectiveSetting, EmbeddingChoices, IdleCloseDeadlines, QuickJobs } from '@goondocks/myco-shared/settings-contract';
import { readQuietPolicy } from '../db/learning/quiet-policy.js';
import { classify, emit } from '../telemetry.js';
import type { ServerEnv } from './adapters.js';
import { readQuickJobs } from './completion/configured-provider.js';
import { IDLE_CLOSE_LEAF } from './settings-writer.js';
import { cleanTaskDocument, DEPLOYMENT_LEAVES, RETIRED_LEAVES, settingsRevisions, settingsSnapshot, settingsWriter, taskOverridesMetadata } from './settings.js';
import { effectiveSettings, embeddingChoices, retiredAnswer } from './settings-policies.js';
import { OUTCOME_TASKS, TASK_TIERS, TASK_WORDS, type RetainedTask } from './task-catalogue.js';

/** An outcome's effective tier and whether a task override supplies it, with the task's name as the catalogue declares it. */
export type TaskTierRow =
  | { task: string; name: string; tier: ReasoningTier; source: 'task' | 'task-override' }
  | { task: string; name: string; tier: null; source: 'invalid'; error: 'invalid_task_tier'; repair: 'reset-task' | 'reset-leaf'; remedy: string };

export const record = (value: unknown): Record<string, unknown> | null =>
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
export async function deploymentSettings(env: ServerEnv, redacted: boolean): Promise<{ leaves: SettingsLeafRow[]; taskTiers: TaskTierRow[]; embedding: EmbeddingChoices | null; quickJobs: QuickJobs }> {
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
