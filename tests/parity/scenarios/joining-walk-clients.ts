import { expect } from 'bun:test';
import type { ParityScenario } from '../harness.ts';
import { casesOf } from '../acceptance/cases.ts';
import { Coverage } from '../acceptance/coverage.ts';
import { accessKey, addTo, ANYONE, boundCredential, people, presents, removeFrom, runsOf } from '../acceptance/personas.ts';
import { heldByTheServer, referenceOutside, searchStartsOver } from '../acceptance/residuals.ts';
import { compareWorlds, nameOthers, openPages, record, replay, secretsOf } from '../acceptance/walk.ts';
import { deploymentOf, embedding, fill, neverHeld, renew, TASKS, working } from '../acceptance/worlds.ts';
import { createProject, owner as asOwner } from '../clients/requests.ts';

const DAY = 86_400_000;
/** Reads whose ranking or window the server keeps, which a second reader who never read before asks for as well. */
const KEPT = new Set(['myco_search', 'myco_cortex prompt_preview', 'POST /context/prompt', 'POST /context/session']);

export const joiningWalkClients: ParityScenario = {
  name: 'joining walk: every machine, key and run read, before and after two more Projects arrive',
  dedicated: { cloudflare: { embeddingFixture: true }, sqliteVec: true, stopRace: true, timeoutMs: 360_000 },
  async run(target) {
    const now = Date.now();
    const stop = await embedding(target);
    try {
      const at = await deploymentOf(target, 2 * TASKS.length + 1);
      const own = await fill(target, target.projectId, { word: `alpha${crypto.randomUUID().slice(0, 8)}`, count: 3, at: now - 3_600_000, repository: 'example/map' }, at);
      own.work = await working(target, own, at);
      const { owner, administrator, member, removed } = await people(target, at), { bound, again } = await boundCredential(target);
      // The runs read first: a run's own page tells that it has read anything.
      const everyone = [runsOf(own.work), bound, await accessKey(target, own.grant.key), owner, administrator, member, removed, ANYONE];
      const cases = casesOf('clients'), coverage = new Coverage(cases), walker = { target, at, now, cases, coverage };
      await renew(target, at);
      const first = await record(walker, everyone, own);
      const second = await record(walker, everyone, own);
      const word = `hidden${crypto.randomUUID().slice(0, 8)}`, others = [`p-${crypto.randomUUID()}`, `p-${crypto.randomUUID()}`] as const;
      for (const id of others) expect((await createProject(target, id, `Project ${word}`)).status).toBe(201);
      const active = await fill(target, others[0], { word, count: 7, at: now - 20 * DAY, agent: 'codex', repository: 'example/source', curated: true }, at);
      await renew(target, at);
      active.work = await working(target, active, at);
      const archived = await fill(target, others[1], { word: `${word}old`, count: 3, at: now - 40 * DAY, repository: 'example/repo' }, at);
      expect((await asOwner(target, `/api/projects/${others[1]}/archive`, { method: 'POST', body: '{}' })).status).toBe(200);
      await renew(target, at);
      await addTo(target, removed.own.memberId, others[0]);
      const cursors = await openPages(walker, removed, active);
      await removeFrom(target, removed.own.memberId, others[0]);
      const after = await record(walker, everyone, own);
      const secrets = [...secretsOf(active), ...secretsOf(archived)], until = Date.now() + 90 * DAY;
      compareWorlds(walker, everyone, [first, second, after], secrets, until);
      // An answer the server kept from the first world would hide what moved: a credential that has read nothing asks too.
      const kept = { ...walker, cases: cases.filter(({ name }) => KEPT.has(name)) };
      compareWorlds(kept, [again], [first, second, await record(kept, [again], own)], secrets, until);
      await replay(walker, removed, cursors);
      await renew(target, at);
      await nameOthers(walker, everyone, own, { active, archived, never: neverHeld(active) }, runsOf(active.work));
      const probe = { walker, own, hidden: active };
      for (const residual of [referenceOutside, searchStartsOver, heldByTheServer]) await coverage.residual(residual(probe, bound));
      coverage.finish('clients', entry => everyone.filter(persona => presents(entry, persona)).map(({ name }) => name));
    } finally { stop(); }
  },
};
