import type { SearchCheckAnswer } from '@goondocks/myco-shared/search-check-contract';
import { SEARCH_CHECK_PLACES } from '@goondocks/myco-shared/search-check';
import { expect } from 'bun:test';
import { embedding } from '../acceptance/worlds.ts';
import { saveSpore } from '../clients/knowledge.ts';
import { mcp, owner, untilPublished } from '../clients/requests.ts';
import type { ParityScenario } from '../harness.ts';

/** A project keeps three questions, by the page and by the tool, and both read what its own search made of them. */
export const searchCheck: ParityScenario = {
  name: 'search check: a question found, one missed, and one whose answer followed its replacement',
  dedicated: { cloudflare: { embeddingFixture: true }, sqliteVec: true, timeoutMs: 120_000 },
  async run(target) {
    const stop = await embedding(target);
    try {
      const path = `/api/projects/${target.projectId}/search-check`;
      const found = await saveSpore(target, 'astronomy telescope galaxy');
      const old = await saveSpore(target, 'sourdough flour');
      const missed = await saveSpore(target, 'knitting wool pattern');
      for (let index = 0; index <= SEARCH_CHECK_PLACES; index += 1) await saveSpore(target, `sailing tide compass harbour ${'abcdefghijklmnopqrstuvwxyz'[index]!.repeat(4)}`);
      const keep = async (question: string, id: string) => expect((await owner(target, `${path}/questions`, { method: 'POST', body: JSON.stringify({ question, answer: { kind: 'spore', id } }) })).status).toBe(200);
      await keep('astronomy telescope galaxy', found.id);
      await keep('sailing tide compass harbour', missed.id);
      await mcp(target, 'myco_spores', { op: 'retrieval_question_add', question: 'sourdough fermentation starter', answer_type: 'spore', answer_id: old.id });
      const next = await saveSpore(target, 'sourdough fermentation starter');
      await mcp(target, 'myco_spores', { op: 'supersede', old_spore_id: old.id, new_spore_id: next.id });
      await target.primeEmbedding!(target.projectId);

      expect((await owner(target, path, { method: 'POST', body: '{}' })).body).toMatchObject({ requested: true, joined: false });
      const read = async () => (await owner<SearchCheckAnswer>(target, path)).body;
      const checked = await untilPublished(target, read, answer => answer.result !== null);
      const standings = Object.fromEntries(checked.questions.map(({ answer, standing, place }) => [answer?.id, { standing, place }]));
      expect(standings).toEqual({ [found.id]: { standing: 'found', place: 1 }, [missed.id]: { standing: 'missed', place: null }, [next.id]: { standing: 'found', place: 1 } });
      expect(checked.questions[0]!.standing).toBe('missed');
      expect(checked.result).toMatchObject({ asked: 3, first: 2, firstTwenty: 2, gone: 0 });
      expect((await mcp<{ result: unknown }>(target, 'myco_cortex', { op: 'retrieval_check' })).result).toEqual(checked.result);
    } finally { stop(); }
  },
};
