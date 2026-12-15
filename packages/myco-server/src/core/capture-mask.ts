import type { CaptureMask, ServerEnv } from './adapters.js';
import { deploymentSecretStore, SecretOpenError } from './secrets.js';

type CaptureStore = Pick<ServerEnv, 'db' | 'wrappingKey'>;
export type CaptureEnv = Pick<ServerEnv, 'db' | 'blobs' | 'wrappingKey'>;

export async function captureMask(env: CaptureStore): Promise<CaptureMask> {
  return deploymentSecretStore(env.db, env.wrappingKey).captureMask();
}

/** A provider cannot receive text until every stored value can be masked. */
export async function providerCaptureMask(env: CaptureStore): Promise<CaptureMask | null> {
  try { return await captureMask(env); }
  catch (error) {
    if (error instanceof SecretOpenError) return null;
    throw error;
  }
}

export async function unreadableSecrets(env: CaptureStore) {
  const rows = await deploymentSecretStore(env.db, env.wrappingKey).list();
  const slots = rows.filter(row => !row.readable).map(row => row.name);
  return slots.length === 0 ? null : {
    kind: 'unreadable_secrets' as const, tone: 'bad' as const, slots,
    action: 'Re-enter or remove the unreadable keys under Provider keys to resume session publication.',
  };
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
