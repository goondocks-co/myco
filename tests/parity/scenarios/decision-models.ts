import { expect } from 'bun:test';
import type { ParityScenario } from '../harness.ts';
import { owner } from '../clients/requests.ts';

export const decisionModels: ParityScenario = {
  name: 'decision models: the server says which provider answers with no key, with a stored key and after its removal',
  dedicated: { timeoutMs: 120_000, cloudflare: { embeddingFixture: 'constant' } },
  async run(target) {
    const included = target.name === 'cloudflare';
    const state = async () => {
      const read = await owner(target, '/api/decision-models');
      expect(read.status).toBe(200);
      return { answering: read.body.answering, standings: read.body.providers.map((row: any) => row.hold?.reason ?? row.standing) };
    };
    const clef = included ? 'clef' : null;
    const without = included ? 'answering' : 'not_offered';
    expect(await state()).toEqual({ answering: clef, standings: ['no_key', without] });
    expect((await owner(target, '/api/secrets/typesafe', { method: 'PUT', body: JSON.stringify({ value: 'parity-typesafe-key' }) })).status).toBe(200);
    expect(await state()).toEqual({ answering: 'jev', standings: ['answering', included ? 'next' : 'not_offered'] });
    expect((await owner(target, '/api/secrets/typesafe', { method: 'DELETE' })).status).toBe(200);
    expect(await state()).toEqual({ answering: clef, standings: ['removed', without] });
  },
};
