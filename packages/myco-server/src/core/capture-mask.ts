import type { CaptureMask, ServerEnv } from './adapters.js';
import type { PreparationStore } from './registered-content.js';
import { deploymentSecretStore, SecretOpenError } from './secrets.js';

type CaptureStore = Pick<ServerEnv, 'db' | 'wrappingKey'>;
export type CaptureEnv = PreparationStore & CaptureStore;

export async function captureMask(env: CaptureStore): Promise<CaptureMask> {
  return deploymentSecretStore(env.db, env.wrappingKey).captureMask();
}

/** The mask, or null while a stored key cannot be opened: no provider or reader receives text it cannot fully mask. */
export async function openCaptureMask(env: CaptureStore): Promise<CaptureMask | null> {
  try { return await captureMask(env); }
  catch (error) {
    if (error instanceof SecretOpenError) return null;
    throw error;
  }
}

/**
 * What stops while any stored key cannot be opened, and the fix: the words Health, a refused tool call and a refused
 * telemetry export all use. Masking needs every stored value, so each of these waits for all of them.
 */
export const UNREADABLE_SECRETS: { paused: string; action: string } = {
  paused: 'Capture, session publishing, saves, prompt memory, run reports and telemetry are paused',
  action: 'Give an agent’s login again under Settings → Agents, and enter any other key again under Settings → Connections, or remove it there if nothing uses it.',
};

/** The stored keys that cannot be opened, with what that pauses and the fix; null when every key opens. */
export async function unreadableSecrets(env: CaptureStore) {
  const rows = await deploymentSecretStore(env.db, env.wrappingKey).list();
  const slots = [...new Set(rows.filter(row => !row.readable).map(row => row.name))];
  return slots.length === 0 ? null : {
    kind: 'unreadable_secrets' as const, tone: 'bad' as const, slots, ...UNREADABLE_SECRETS,
  };
}

/** What a caller reads when its text could not be masked: what is paused, and the administrator's step that ends it. */
export const UNREADABLE_SECRETS_REFUSAL = `${UNREADABLE_SECRETS.paused}, because this server cannot open a stored provider key. An administrator can fix it: ${UNREADABLE_SECRETS.action} Then repeat this.`;

export async function maskWrite<T extends Record<string, unknown>>(env: CaptureStore, input: T, fields: readonly string[]): Promise<T> {
  if (!fields.some(field => input[field] !== undefined && input[field] !== null)) return input;
  return maskFields(await captureMask(env), input, fields) as T;
}

/** Mask free text and structured content while leaving protocol fields and references intact. */
export function maskFields(mask: CaptureMask, input: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> {
  const result: Record<string, unknown> = { ...input };
  for (const field of fields) {
    const value = input[field];
    if (typeof value === 'string') result[field] = mask(value);
    else if (value !== null && typeof value === 'object') result[field] = JSON.parse(mask(JSON.stringify(value)));
  }
  return result;
}
