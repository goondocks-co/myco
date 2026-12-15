import type { HarnessCredentialKind } from '@goondocks/myco-shared/harness-providers';
import type { ProviderSlotName } from '@goondocks/myco-shared/provider-slots';
import { slotTakesSubscription, type SecretSlotName } from '@goondocks/myco-shared/secret-slots';
import type { QuickJobsProviderKey } from '@goondocks/myco-shared/settings-contract';
import type { RelationalStore, SecretWrappingKey } from './adapters.js';
import { deploymentSecretStore } from './secrets.js';

/** Fixed-provider clients open only their own Deployment credential slot. */
export function openProviderCredential(db: RelationalStore, key: SecretWrappingKey, provider: ProviderSlotName): Promise<string | null> {
  return deploymentSecretStore(db, key).get(provider);
}

/** Whether a fixed provider's slot holds a key this server can open, read without opening it. */
export async function providerCredentialReady(db: RelationalStore, key: SecretWrappingKey, provider: ProviderSlotName): Promise<boolean> {
  const described = await deploymentSecretStore(db, key).describe(provider);
  return described.configured && described.readable;
}

/**
 * The one judgement of a bundled provider's stored key, by the value's kind and never by what the slot's agents take: a
 * subscription token is no provider's API key. Its words follow the slot: `subscription` where the slot's agents take
 * one, so an admin may have stored it on purpose, and `not_api_key` where they do not.
 */
export function providerKeyVerdict(provider: SecretSlotName, kind: HarnessCredentialKind | null): QuickJobsProviderKey {
  if (kind !== 'subscription') return 'ready';
  return slotTakesSubscription(provider) ? 'subscription' : 'not_api_key';
}

/** Whether a fixed provider's slot holds an API key its API accepts, read without handing the key out. */
export async function providerApiKeyState(db: RelationalStore, key: SecretWrappingKey, provider: ProviderSlotName): Promise<QuickJobsProviderKey> {
  const described = await deploymentSecretStore(db, key).describe(provider);
  if (!described.configured) return 'none';
  if (!described.readable) return 'unreadable';
  return providerKeyVerdict(provider, described.kind);
}

/** The optional key for the operator-selected single-turn endpoint. */
export function openCompletionCredential(db: RelationalStore, key: SecretWrappingKey): Promise<string | null> {
  return deploymentSecretStore(db, key).get('single-turn');
}
