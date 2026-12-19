import { expect } from 'bun:test';
import type { ParityScenario } from '../harness.ts';
import { casesOf } from '../acceptance/cases.ts';
import { Coverage } from '../acceptance/coverage.ts';
import { addTo, people, presents, removeFrom } from '../acceptance/personas.ts';
import { runnerBusy, spanWithTwoDestinations } from '../acceptance/residuals.ts';
import { askAgain, compareWorlds, nameOthers, openPages, record, replay, secretsOf } from '../acceptance/walk.ts';
import { deploymentOf, embedding, fill, neverHeld, renew } from '../acceptance/worlds.ts';
import { createProject, owner } from '../clients/requests.ts';

const DAY = 86_400_000;

export const joiningWalkDashboard: ParityScenario = {
  name: 'joining walk: every dashboard read, before and after two more Projects arrive',
  dedicated: { cloudflare: { embeddingFixture: true }, sqliteVec: true, stopRace: true, timeoutMs: 360_000 },
  async run(target) {
    const now = Date.now();
    const stop = await embedding(target);
    try {
      const at = await deploymentOf(target);
      const own = await fill(target, target.projectId, { word: `alpha${crypto.randomUUID().slice(0, 8)}`, count: 3, at: now - 3_600_000, repository: 'example/map' }, at);
      const everyone = Object.values(await people(target, at)), removed = everyone.find(({ name }) => name === 'removed member')!;
      const cases = casesOf('dashboard'), coverage = new Coverage(cases), walker = { target, at, now, cases, coverage };
      const first = await record(walker, everyone, own);
      const second = await record(walker, everyone, own);
      const word = `hidden${crypto.randomUUID().slice(0, 8)}`, others = [`p-${crypto.randomUUID()}`, `p-${crypto.randomUUID()}`] as const;
      for (const id of others) expect((await createProject(target, id, `Project ${word}`)).status).toBe(201);
      const active = await fill(target, others[0], { word, count: 7, at: now - 20 * DAY, agent: 'codex', repository: 'example/source', curated: true }, at);
      const archived = await fill(target, others[1], { word: `${word}old`, count: 3, at: now - 40 * DAY, repository: 'example/repo' }, at);
      expect((await owner(target, `/api/projects/${others[1]}/archive`, { method: 'POST', body: '{}' })).status).toBe(200);
      // The removed member reads the active Project while they are in it, and keeps every cursor it gave them.
      await addTo(target, removed.own.memberId, others[0]);
      const cursors = await openPages(walker, removed, active);
      await removeFrom(target, removed.own.memberId, others[0]);
      await renew(target, at);
      const after = await record(walker, everyone, own);
      compareWorlds(walker, everyone, [first, second, after], [...secretsOf(active), ...secretsOf(archived)], Date.now() + 90 * DAY);
      await replay(walker, removed, cursors);
      await nameOthers(walker, everyone, own, { active, archived, never: neverHeld(active) });
      const probe = { walker, own, hidden: active };
      await renew(target, at);
      for (const persona of everyone) await coverage.residual(runnerBusy(probe, persona));
      await coverage.residual(spanWithTwoDestinations(probe, everyone.find(({ name }) => name === 'member')!));
      // A removed runner is told of by its last run: one that worked for another Project is removed, and only now listed.
      expect((await owner(target, `/api/runners/${at.worker.runnerId}/remove`, { method: 'POST', body: '{}' })).status).toBe(200);
      await askAgain(walker, everyone, own, 'GET /api/runners/removed', secretsOf(archived));
      coverage.finish('dashboard', entry => everyone.filter(persona => presents(entry, persona)).map(({ name }) => name));
    } finally { stop(); }
  },
};
