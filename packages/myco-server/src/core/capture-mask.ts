import { maskCapturedSecrets } from '@goondocks/myco-shared/secret-shapes';
import type { CaptureMask, ServerEnv } from './adapters.js';
import { deploymentSecretStore } from './secrets.js';

type CaptureStore = Pick<ServerEnv, 'db'> & Partial<Pick<ServerEnv, 'wrappingKey'>>;

/** A bare content store has no configuration. Deployment requests and wakes carry their key handle. */
export async function captureMask(env: CaptureStore): Promise<CaptureMask> {
  return env.wrappingKey === undefined ? maskCapturedSecrets : deploymentSecretStore(env.db, env.wrappingKey).captureMask();
}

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
