import { PROFILE_HARNESSES, isReasoningTier, modelRefusal, effortRefusal, profileSupported, type ExecutionProfile, type ProfileCapability, type ReasoningTier } from '@goondocks/myco-shared/execution-profile';
import { invalidTaskTier } from '@goondocks/myco-shared/run-holds';
import { noModelForTier, profileUnsupported } from '@goondocks/myco-shared/run-holds';
import { TASK_EXECUTION_PROFILES, TASK_TIERS } from './task-catalogue.js';

/** Decode a stored leaf; malformed settings remain a visible resolution refusal. */
function profileSetting(raw: string | undefined): unknown {
  if (raw === undefined) return undefined;
  try { return JSON.parse(raw); } catch { return null; }
}

export const taskOverride = (settings: ReadonlyMap<string, string>, task: string): Record<string, unknown> => {
  const tasks = profileSetting(settings.get('agent.tasks'));
  if (tasks === null || typeof tasks !== 'object' || Array.isArray(tasks)) return {};
  const value: unknown = (tasks as Record<string, unknown>)[task];
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
};

/** The manifest that explicitly declares a task's fixed model family. */
export function fixedTaskHarness(task: string): string | null {
  const fixed = TASK_EXECUTION_PROFILES[task];
  return fixed === undefined ? null : Object.keys(PROFILE_HARNESSES)
    .find(harness => PROFILE_HARNESSES[harness]!.modelFamilies?.includes(fixed.model)) ?? null;
}

type ProfileResolution = { profile: ExecutionProfile } | { reason: string };

/** A malformed stored task tier holds this task by name until Settings repairs it. */
export function taskTierRefusal(task: string, settings: ReadonlyMap<string, string>): string | null {
  if (TASK_EXECUTION_PROFILES[task] !== undefined) return null;
  const tasks = profileSetting(settings.get('agent.tasks'));
  if (tasks === undefined) return null;
  if (tasks === null || typeof tasks !== 'object' || Array.isArray(tasks)) return invalidTaskTier(task);
  const entry: unknown = (tasks as Record<string, unknown>)[task];
  if (entry === undefined) return null;
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return invalidTaskTier(task);
  const tier = (entry as Record<string, unknown>).reasoningLevel;
  return tier === undefined || isReasoningTier(tier) ? null : invalidTaskTier(task);
}

/** The models and efforts chosen for an agent; a tier left out or null keeps the agent's default. */
export type ProfileChoices = { models: Partial<Record<ReasoningTier, string | null>>; efforts: Partial<Record<ReasoningTier, string | null>> };

/** The model and effort one agent runs a task with: the task's own pin, then what was chosen for the agent, then its defaults. */
export function resolveExecutionProfile(task: string, harness: string, capability: ProfileCapability | undefined, settings: ReadonlyMap<string, string>, chosen: ProfileChoices): ProfileResolution {
  const unsupported = { reason: profileUnsupported(harness) };
  const fixed = TASK_EXECUTION_PROFILES[task];
  if (fixed !== undefined) {
    if (harness !== fixedTaskHarness(task) || !isReasoningTier(TASK_TIERS[task])) return unsupported;
    const profile: ExecutionProfile = { tier: TASK_TIERS[task]!, model: fixed.model, effort: fixed.effort, sources: { tier: 'task', model: 'default' } };
    return profileSupported(profile, capability) ? { profile } : unsupported;
  }
  const tierRefusal = taskTierRefusal(task, settings);
  if (tierRefusal !== null) return { reason: tierRefusal };
  if (capability === undefined || capability.model === 'none') return unsupported;
  const override = taskOverride(settings, task);
  const tier = override.reasoningLevel === undefined ? TASK_TIERS[task] : override.reasoningLevel;
  if (!isReasoningTier(tier)) return unsupported;
  const defaults = PROFILE_HARNESSES[harness];
  const configuredModel = chosen.models[tier] ?? undefined;
  const pinned = override.harness === harness && override.model !== undefined;
  const model = pinned ? override.model : configuredModel === undefined ? defaults?.models[tier] : configuredModel;
  if (model === undefined || model === null) return { reason: noModelForTier(harness, tier) };
  const effort = chosen.efforts[tier] ?? defaults?.efforts[tier] ?? null;
  if (modelRefusal(harness, model) !== null || (effort !== null && effortRefusal(harness, effort) !== null)) return unsupported;
  const profile: ExecutionProfile = {
    tier, model: model as string, effort: effort as string | null,
    sources: { tier: override.reasoningLevel === undefined ? 'task' : 'task-override', model: pinned ? 'task-pin' : configuredModel === undefined ? 'default' : 'configured' },
  };
  return profileSupported(profile, capability) ? { profile } : unsupported;
}
