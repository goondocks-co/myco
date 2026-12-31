import { withDeadline } from '../deadline.js';
import { openCaptureMask } from '../capture-mask.js';
import type { CaptureMask, OutboundFetch, RelationalStore, SecretWrappingKey } from '../adapters.js';
import type { EmbeddingAbsence } from '@goondocks/myco-shared/vocabulary';
import type { DeploymentTarget } from '@goondocks/myco-shared/settings-contract';
import { EMBEDDING_CATALOGUE } from '@goondocks/myco-shared/settings-contract';
import { isSecretSlotName, type SecretSlotName } from '@goondocks/myco-shared/secret-slots';
import { storedEmbedding } from '../settings.js';
import { readSwitch } from './switch-store.js';
import { openProviderCredential, providerApiKeyState, providerCredentialReady } from '../provider-credentials.js';
import { providerHttp } from '../provider-http.js';
import { embeddingText, embeddingValues, failureDetail, retryAfterMs, EmbeddingUnavailable, EMBEDDING_TIMEOUT_MS, type EmbeddingProvider } from './provider.js';
import { resolveEmbedding, type EmbeddingResolution, type EmbeddingSelection, type StoredEmbedding } from './policy.js';

/** What the platform contributes to embedding: its target, and the provider its own binding serves a model through, where it has one. */
export interface EmbeddingPlatform {
  target: DeploymentTarget;
  bindingProvider?: (selection: EmbeddingSelection, mask: CaptureMask) => EmbeddingProvider;
}

/** The provider an embedding choice resolves to, or why it cannot compute vectors on this Deployment now: `absence` decides, `reason` is for a person. */
export type EmbeddingProviderAnswer = { provider: EmbeddingProvider; reason: null } | { provider: null; absence: EmbeddingAbsence; reason: string };

/** The key slot an embedding choice names, or null when it needs none. */
const slotOf = (stored: StoredEmbedding, target: DeploymentTarget) => resolveEmbedding(stored, target).selection?.credential ?? null;

/** The stored keys search by meaning uses: the chosen provider's, and that of the one a switch is moving to. */
export async function embeddingKeySlots(db: RelationalStore): Promise<SecretSlotName[]> {
  const [stored, switching] = await Promise.all([storedEmbedding(db), readSwitch(db)]);
  return [stored['embedding.provider'], switching?.provider].filter((provider): provider is SecretSlotName => typeof provider === 'string' && isSecretSlotName(provider));
}

/** What an embedding choice resolves to on this Deployment, judged against the credentials and binding it has. */
async function resolutionOf(db: RelationalStore, wrappingKey: SecretWrappingKey, platform: EmbeddingPlatform, stored: StoredEmbedding): Promise<EmbeddingResolution> {
  const slot = slotOf(stored, platform.target);
  const ready = slot !== null && await providerCredentialReady(db, wrappingKey, slot);
  return resolveEmbedding(stored, platform.target, {
    workersAi: platform.bindingProvider !== undefined,
    credentials: new Set(ready ? [slot] : []),
  });
}

/** The embedding selection this Deployment searches with, and what each embedding leaf resolves to: the one policy search and Settings share. */
export async function embeddingResolution(db: RelationalStore, wrappingKey: SecretWrappingKey, platform: EmbeddingPlatform): Promise<EmbeddingResolution> {
  return resolutionOf(db, wrappingKey, platform, await storedEmbedding(db));
}

/** A provider reached over HTTP. A credential travels only to its provider's own fixed endpoint. */
function httpEmbeddingProvider(selection: EmbeddingSelection & { url: string }, credential: string | null, outbound: OutboundFetch, mask: CaptureMask): EmbeddingProvider {
  const ollama = EMBEDDING_CATALOGUE[selection.provider].api === 'ollama';
  const post = providerHttp(outbound, async (response, kind) => {
    if (kind === 'redirect') return new EmbeddingUnavailable(`embedding provider refused redirect (HTTP ${response.status})`, { kind, status: response.status });
    const said = await response.text().then(failureDetail, () => null);
    return new EmbeddingUnavailable(`embedding provider returned HTTP ${response.status}`,
      { kind, status: response.status, retryAfterMs: retryAfterMs(response.headers.get('retry-after'), Date.now()), detail: said });
  });
  return {
    modelKey: selection.modelKey,
    embed: (text) => withDeadline(EMBEDDING_TIMEOUT_MS, async (signal) => {
      let response: Response;
      try {
        response = await post({ url: selection.url, credential, signal, body: { model: selection.model, input: [embeddingText(text, mask)] } });
      } catch (error) {
        if (error instanceof EmbeddingUnavailable) throw error;
        if (signal.aborted) throw new EmbeddingUnavailable('embedding provider timed out', { kind: 'timeout' });
        throw new EmbeddingUnavailable('embedding provider could not be reached', { kind: 'unreachable', detail: failureDetail(error) });
      }
      let body: { embeddings?: unknown[]; data?: Array<{ embedding?: unknown }> };
      try { body = await response.json(); }
      catch (error) { if (signal.aborted) throw new EmbeddingUnavailable('embedding provider timed out', { kind: 'timeout' }); throw error; }
      return embeddingValues(ollama ? body.embeddings?.[0] : body.data?.[0]?.embedding);
    }),
  };
}

/** The provider an embedding choice resolves to on this Deployment, or why there is none; with no choice named, the stored one. */
export async function embeddingProviderFor(
  db: RelationalStore, wrappingKey: SecretWrappingKey, outbound: OutboundFetch, platform: EmbeddingPlatform, choice?: StoredEmbedding,
): Promise<EmbeddingProviderAnswer> {
  const stored = choice ?? await storedEmbedding(db);
  const { selection, reason } = await resolutionOf(db, wrappingKey, platform, stored);
  if (selection === null) {
    const slot = slotOf(stored, platform.target);
    const unreadable = slot !== null && await providerApiKeyState(db, wrappingKey, slot) === 'unreadable';
    return { provider: null, absence: unreadable ? 'key_unreadable' : 'not_configured', reason: reason ?? 'No embedding provider is chosen.' };
  }
  const mask = await openCaptureMask({ db, wrappingKey });
  if (mask === null) return { provider: null, absence: 'key_unreadable', reason: 'Myco can’t read a stored key. Give an agent’s login again under Settings → Agents, or enter or remove any other key under Settings → Connections.' };
  if (selection.url === null) {
    const bound = platform.bindingProvider?.(selection, mask);
    return bound === undefined ? { provider: null, absence: 'not_configured', reason: 'Workers AI is not set up on this server.' } : { provider: bound, reason: null };
  }
  const credential = selection.credential === null ? null : await openProviderCredential(db, wrappingKey, selection.credential);
  if (selection.credential !== null && credential === null) {
    return { provider: null, absence: 'not_configured', reason: `No ${EMBEDDING_CATALOGUE[selection.provider].label} key is stored. Add one under Settings → Connections.` };
  }
  return { provider: httpEmbeddingProvider({ ...selection, url: selection.url }, credential, outbound, mask), reason: null };
}

/** The provider the embedding policy selects on this Deployment, or null when semantic search is off. */
export async function configuredEmbeddingProvider(db: RelationalStore, wrappingKey: SecretWrappingKey, outbound: OutboundFetch, platform: EmbeddingPlatform): Promise<EmbeddingProvider | null> {
  return (await embeddingProviderFor(db, wrappingKey, outbound, platform)).provider;
}
