import { CAPTURE_TEXT, MASKED_TEXT, SERVER_VALUE, MASKED_SERVER_VALUE } from '../helpers/secret-corpus.js';
import { describe, expect, it } from 'bun:test';
import { QUICK_JOBS_PROVIDERS } from '@goondocks/myco-shared/settings-contract';
import { configuredCompletionProvider } from '@myco-server-worker/core/completion/configured-provider.js';
import { cloudflareCompletionProvider } from '@myco-server-worker/platform/cloudflare/completion.js';
import { isHeld, type QuickJobsCompletion } from '@myco-server-worker/core/completion/provider.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
import { deploymentSecretStore } from '@myco-server-worker/core/secrets.js';
import { wrappingKeyFromText } from '@myco-server-worker/platform/wrapping-key.js';
import { sqliteEnv } from './helpers/fixtures.js';

const request = { messages: [{ role: 'user' as const, content: 'Give the title' }], schema: { type: 'object' } };
const body = { choices: [{ message: { content: '{"title":"Done"}' } }], usage: { prompt_tokens: 12, completion_tokens: 5 } };
/** The model that answers, where one does; these cases store no bundled provider, so none is held. */
const answering = (answer: QuickJobsCompletion) => { if (answer !== null && isHeld(answer)) throw new Error('quick jobs are held'); return answer; };

describe('platform completions', () => {
  it('leaves native unconfigured until both endpoint and model are saved, refuses credentials in URLs, and uses HTTP without a key', async () => {
    const f = sqliteEnv();
    f.env.SESSION_SECRET = SERVER_VALUE;
    const outbound: typeof f.serverEnv.outbound = async (_url, init) => {
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      expect(JSON.parse(String(init?.body)).messages).toEqual([{ role: 'user', content: MASKED_TEXT + "\n" + MASKED_SERVER_VALUE }]);
      return Response.json(body);
    };
    const get = async () => answering(await configuredCompletionProvider(f.db, f.serverEnv.wrappingKey, outbound, { target: 'bun' }));
    expect(await get()).toBeNull();
    const writer = settingsWriter(f.db, { target: 'bun' });
    const actor = 'mem_machine_1';
    expect((await writer.setLeaf('single_turn.base_url', 'http://user:pass@localhost/v1', actor, 1, 0)).applied).toBe(false);
    expect((await writer.setLeaf('single_turn.base_url', 'http://titles.example.com/v1', actor, 2, 0)).applied).toBe(false);
    expect((await writer.setLeaf('single_turn.base_url', 'http://titles.localhost/v1', actor, 2, 0)).applied).toBe(false);
    expect((await writer.setLeaf('single_turn.base_url', 'http://localhost:1234/v1', actor, 2, 0)).applied).toBe(true);
    expect(await get()).toBeNull();
    expect((await writer.setLeaf('single_turn.model', 'local-model', actor, 3, 0)).applied).toBe(true);
    expect(await (await get())!.complete({ messages: [{ role: 'user', content: CAPTURE_TEXT + "\n" + SERVER_VALUE }] })).toMatchObject({ text: '{"title":"Done"}' });
    f.sqlite.close();
  });

  it('sends quick jobs to each bundled provider at its own address with its own API key only, holds a choice that cannot answer, and lets no stored provider revive an address', async () => {
    const f = sqliteEnv();
    const received: Array<{ url: string; key: string | null; model: unknown; limits: string[] }> = [];
    const outbound: typeof f.serverEnv.outbound = async (url, init) => {
      const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      received.push({ url: String(url), key: new Headers(init?.headers).get('authorization'), model: sent.model, limits: Object.keys(sent).filter((name) => name.startsWith('max_')) });
      return Response.json(body);
    };
    const wrappingKey = wrappingKeyFromText(async () => btoa(String.fromCharCode(...new Uint8Array(32).fill(7))), 'test');
    const answerer = () => configuredCompletionProvider(f.db, wrappingKey, outbound, { target: 'bun' });
    const ask = async () => { const answer = await answerer(); if (answer === null || isHeld(answer)) return answer; await answer.complete(request); return received.at(-1); };
    const stored = () => f.sqlite.query(`SELECT leaf, value FROM deployment_settings WHERE leaf LIKE 'single_turn.%' ORDER BY leaf`).all();
    const secrets = deploymentSecretStore(f.db, wrappingKey);
    for (const provider of QUICK_JOBS_PROVIDERS) await secrets.put(provider.slot, `sk-${provider.id}-api-key`, 'test', 1);
    await secrets.put('single-turn', 'own-address-key', 'test', 1);
    const writer = settingsWriter(f.db, { target: 'bun' });
    expect((await writer.setLeaf('single_turn.base_url', 'http://localhost:1234/v1', 'test', 2, 0)).applied).toBe(true);
    expect((await writer.setLeaf('single_turn.model', 'local-model', 'test', 3, 0)).applied).toBe(true);
    expect(await ask()).toEqual({ url: 'http://localhost:1234/v1/chat/completions', key: 'Bearer own-address-key', model: 'local-model', limits: ['max_tokens'] });

    // Any write of a provider is the one choice of who answers: it removes the address and model, and the provider
    // answers at its own address, with its listed default, its own key and its own name for the output limit.
    for (const provider of QUICK_JOBS_PROVIDERS) {
      expect((await writer.setLeaf('single_turn.provider', provider.id, 'test', 4)).applied).toBe(true);
      expect(stored()).toEqual([{ leaf: 'single_turn.provider', value: JSON.stringify(provider.id) }]);
      expect({ provider: provider.id, sent: await ask() }).toEqual({ provider: provider.id,
        sent: { url: `${provider.base}/chat/completions`, key: `Bearer sk-${provider.id}-api-key`, model: provider.models[0]!.id, limits: ['max_completion_tokens'] } });
    }

    // A subscription token is no provider's API key, whichever slot holds it: the choice is held and nothing is sent.
    const sentBefore = received.length;
    const anthropic = QUICK_JOBS_PROVIDERS.find((provider) => provider.id === 'anthropic')!;
    const openai = QUICK_JOBS_PROVIDERS.find((provider) => provider.id === 'openai')!;
    await secrets.put(openai.slot, 'sk-ant-oat01-subscription-token', 'test', 5);
    expect(await ask()).toEqual({ held: { reason: 'not_api_key', provider: { id: 'openai', label: 'OpenAI' } } });
    expect((await writer.setLeaf('single_turn.provider', anthropic.id, 'test', 5)).applied).toBe(true);
    await secrets.put(anthropic.slot, 'sk-ant-oat01-subscription-token', 'test', 5);
    expect(await ask()).toEqual({ held: { reason: 'subscription', provider: { id: 'anthropic', label: 'Anthropic' } } });
    await secrets.delete(anthropic.slot, 'test', 6);
    expect(await ask()).toEqual({ held: { reason: 'none', provider: { id: 'anthropic', label: 'Anthropic' } } });

    // A stored provider decides whatever address is stored beside it (older data, a restore): one Myco does not offer is
    // held, never a reason to use the address, and one it offers answers.
    const restore = (provider: string) => {
      f.sqlite.run(`DELETE FROM deployment_settings WHERE leaf LIKE 'single_turn.%'`);
      for (const [leaf, value] of [['single_turn.provider', provider], ['single_turn.base_url', 'http://localhost:1234/v1'], ['single_turn.model', 'local-model']]) {
        f.sqlite.run(`INSERT INTO deployment_settings (leaf, value, updated_at, updated_by) VALUES (?, ?, 1, 'historic')`, [leaf, JSON.stringify(value)]);
      }
    };
    restore('not-bundled');
    expect(await ask()).toEqual({ held: { reason: 'not_offered' } });
    expect(received.length).toBe(sentBefore);
    restore(openai.id);
    await secrets.put(openai.slot, 'sk-openai-api-key', 'test', 7);
    expect(await ask()).toMatchObject({ url: `${openai.base}/chat/completions`, key: 'Bearer sk-openai-api-key' });
    // An answer that repeats the key it was asked with reads without it, though the slot has another key by then.
    const answering = async (_url: unknown, init?: RequestInit) => {
      await secrets.put(openai.slot, 'sk-openai-later-key', 'test', 7);
      return Response.json({ choices: [{ message: { content: `the key is ${new Headers(init?.headers).get('authorization')}` } }] });
    };
    const echoed = await configuredCompletionProvider(f.db, wrappingKey, answering as typeof outbound, { target: 'bun' }) as { complete: (ask: typeof request) => Promise<{ text: string }> };
    expect((await echoed.complete(request)).text).toMatch(/^the key is Bearer \*+$/);
    // Removing the provider is the same choice: the dormant address and model go with it.
    expect((await writer.resetLeaf('single_turn.provider', 'test', 8)).applied).toBe(true);
    expect(stored()).toEqual([]);
    f.sqlite.close();
  });

  it('names provider HTTP and malformed answer failures without copying provider text', async () => {
    const provider = cloudflareCompletionProvider({ run: async () => ({ response: null }) }, 'model');
    await expect(provider.complete(request)).rejects.toMatchObject({ code: 'invalid_response' });
    const failed = cloudflareCompletionProvider({ run: async () => { throw new Error('private provider text'); } }, 'model');
    await expect(failed.complete(request)).rejects.toMatchObject({ code: 'unreachable', message: 'completion_unreachable' });
  });
});
