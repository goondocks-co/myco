/**
 * Hook payload normalization layer.
 *
 * Each agent sends different field names in hook stdin (e.g., Claude Code uses
 * `session_id`, VS Code uses `sessionId`, Windsurf uses `trajectory_id`).
 * This module detects the active agent from the build-time generated hook
 * config (`hook-config.generated.ts` — no YAML or Zod on the hook hot path)
 * and maps the raw input to a canonical shape that all hooks can consume
 * uniformly.
 */

import { HOOK_CONFIG, type HookConfigEntry } from './hook-config.generated.js';
import { readSymbiontFlag } from './symbiont-flag.js';
import type { HookFieldPath } from '../symbionts/adapter.js';
import { getAtPath } from '../utils/dot-path.js';
import { delegatedTranscript } from '@goondocks/myco-shared/cursor-parser';
import { normalizePromptKey } from '@goondocks/myco-shared/prompt-identity';

/** Canonical hook input with normalized field names. */
export interface NormalizedHookInput {
  /** Detected agent name from manifest (e.g., 'claude-code', 'codex', 'windsurf'). */
  agent: string;
  sessionId?: string;
  transcriptPath?: string;
  lastResponse?: string;
  prompt?: string;
  toolName?: string;
  toolInput?: string | Record<string, unknown>;
  toolOutput?: string | number | boolean | Record<string, unknown> | unknown[];
  toolError?: string;
  toolKey?: string;
  delegationId?: string;
  delegationType?: string;
  childId?: string;
  /** The harness's own key for this submission, at the field its manifest's `promptIdentity.hookKey` names; absent when the harness sent none. */
  promptKey?: string;
  /** The full raw input for any fields not covered by the mapping. */
  raw: Record<string, unknown>;
}

/** The agent of a hook no manifest was detected for: none. The hook refuses to capture it (`member/capture.ts`). */
export const NO_AGENT = '';

/** The facts normalization reads for one symbiont, from the generated hook config. */
interface HookSymbiont {
  name: string;
  hookFields: HookConfigEntry['hookFields'];
  promptKeyField?: string;
}

/** The manifest last resolved for one symbiont flag and one config entry. */
let cachedManifest: { name: string | undefined; entry: HookConfigEntry | undefined; manifest: HookSymbiont | null } | undefined;

/**
 * The symbiont driving this hook invocation: the one its command names (`--symbiont <name>`), which the installer
 * renders into every hook command it writes. Nothing else names one: a command that names none, or a harness no
 * manifest knows, is no symbiont's, and the hook refuses it (`member/capture.ts`).
 *
 * Resolved again when the command names a different symbiont or its config entry is a different object.
 */
function detectManifest(): HookSymbiont | null {
  const name = readSymbiontFlag(process.argv);
  const entry = name === undefined ? undefined : HOOK_CONFIG[name];
  if (cachedManifest && cachedManifest.name === name && cachedManifest.entry === entry) return cachedManifest.manifest;
  const manifest = entry === undefined ? null : { name: name!, hookFields: entry.hookFields, promptKeyField: entry.promptIdentity.hookKey };
  cachedManifest = { name, entry, manifest };
  return manifest;
}

/**
 * The session id a harness writes into its transcript path, for a payload that carries none: the first group of the
 * first of its manifest's `hookFields.sessionIdFromTranscriptPath` patterns that matches the path (forward slashes).
 */
function deriveSessionIdFromTranscriptPath(
  manifest: HookSymbiont,
  transcriptPath: string | undefined,
): string | undefined {
  if (!transcriptPath) return undefined;

  const normalized = transcriptPath.replace(/\\/g, '/');
  for (const pattern of manifest.hookFields.sessionIdFromTranscriptPath ?? []) {
    const match = new RegExp(pattern).exec(normalized);
    if (match?.[1]) return match[1];
  }

  return undefined;
}

export function isHookObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const text = (value: unknown): value is string => typeof value === 'string';
const toolInput = (value: unknown) => text(value) || isHookObject(value);
const toolOutput = (value: unknown): value is NonNullable<NormalizedHookInput['toolOutput']> =>
  toolInput(value) || Array.isArray(value) || typeof value === 'number' || typeof value === 'boolean';

/** Undefined for absent or empty aliases, null when supplied aliases all have the wrong shape. */
function select<T>(input: Record<string, unknown>, field: HookFieldPath, accepts: (value: unknown) => value is T): T | null | undefined {
  let missing: null | undefined;
  for (const path of typeof field === 'string' ? [field] : field) {
    const value = getAtPath(input, path);
    if (value == null || value === '') continue;
    if (accepts(value)) return value;
    missing = null;
  }
  return missing;
}

/** The session named in the payload itself. Environment and transcript fallbacks are separate evidence. */
export function hookPayloadSessionId(input: Record<string, unknown>, fields: HookConfigEntry['hookFields']) {
  return select(input, fields.sessionId, text);
}

export class HookInputRefusal extends Error {}

export function normalizeHookInput(input: unknown, hook?: string): NormalizedHookInput {
  if (!isHookObject(input)) throw new HookInputRefusal('hook input must be a JSON object');
  const manifest = detectManifest();
  if (manifest === null) return { agent: NO_AGENT, raw: input };
  const fields = manifest.hookFields;
  const readText = (field: HookFieldPath) => select(input, field, text) ?? undefined;
  let transcriptPath = readText(fields.transcriptPath);
  const sessionIdFromInput = hookPayloadSessionId(input, fields);
  if (sessionIdFromInput === null) throw new HookInputRefusal('session id must be text');
  let sessionId = sessionIdFromInput
    ?? deriveSessionIdFromTranscriptPath(manifest, transcriptPath)
    ?? (fields.sessionIdEnv ? process.env[fields.sessionIdEnv] : undefined)
    ?? process.env.MYCO_SESSION_ID;
  if (hook === 'stop' && fields.shutdownReason !== undefined && input.reason === fields.shutdownReason) {
    return { agent: manifest.name, raw: input };
  }
  let childId: string | undefined;
  const delegationType = fields.delegationType && readText(fields.delegationType);
  let delegationId = fields.delegationId && readText(fields.delegationId);
  if (fields.delegationId !== undefined) {
    // A child has both a flat transcript and a nested copy. Only the flat file carries turn boundaries.
    const child = delegatedTranscript(transcriptPath);
    const lifecycle = hook === 'subagent-start' || hook === 'subagent-stop';
    if (child && child.childId === sessionId) {
      if (hook !== 'post-tool-use' && hook !== 'post-tool-use-failure' && hook !== 'subagent-stop') return { agent: manifest.name, raw: input };
      childId = delegationId = sessionId;
      sessionId = child.parentId;
      transcriptPath = child.flat;
    } else if (child || (!lifecycle && (delegationType || delegationId)) || (lifecycle && (!delegationId || delegationId === sessionId))) {
      // The parent owns lifecycle events even before the child's transcript exists.
      return { agent: manifest.name, raw: input };
    }
  }
  const promptKey = manifest.promptKeyField === undefined ? undefined : normalizePromptKey(getAtPath(input, manifest.promptKeyField));

  return {
    agent: manifest.name,
    sessionId,
    transcriptPath,
    ...(childId && { childId }),
    ...(delegationId && { delegationId }),
    ...(delegationType && { delegationType }),
    ...(fields.toolKey && { toolKey: readText(fields.toolKey) }),
    lastResponse: readText(fields.lastResponse),
    prompt: readText(fields.prompt),
    toolName: readText(fields.toolName),
    toolInput: select(input, fields.toolInput, toolInput) ?? undefined,
    toolOutput: select(input, fields.toolOutput, toolOutput) ?? undefined,
    ...(fields.toolError === undefined ? {} : { toolError: readText(fields.toolError) }),
    ...(promptKey === undefined ? {} : { promptKey }),
    raw: input,
  };
}
