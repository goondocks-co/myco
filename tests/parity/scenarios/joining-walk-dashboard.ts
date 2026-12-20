import { expect } from 'bun:test';
import { people } from '../acceptance/personas.ts';
import { nothingOfOthers, runnerBusy, spanWithTwoDestinations } from '../acceptance/residuals.ts';
import { joiningWalk, walkReads } from '../acceptance/stage.ts';
import { askAgain, secretsOf } from '../acceptance/walk.ts';
import { renew } from '../acceptance/worlds.ts';
import { person } from '../clients/identity.ts';
import { owner } from '../clients/requests.ts';

export const joiningWalkDashboard = joiningWalk('dashboard', 'every dashboard read, before and after two more Projects arrive', false, async stage => {
  const { walker, own } = stage, { target, at, coverage } = walker, persons = await people(target, at), everyone = Object.values(persons);
  const { active, archived } = await walkReads(stage, everyone), probe = { walker, own, hidden: active };
  await renew(target, at);
  for (const persona of everyone) await coverage.residual(runnerBusy(probe, persona));
  await coverage.residual(nothingOfOthers(probe, persons.member, (await person(target, '819999999')).session));
  await coverage.residual(spanWithTwoDestinations(probe, persons.member));
  // A removed runner is told of by its last run: one that worked for another Project is removed, and only now listed.
  expect((await owner(target, `/api/runners/${at.worker.runnerId}/remove`, { method: 'POST', body: '{}' })).status).toBe(200);
  await askAgain(walker, everyone, own, 'GET /api/runners/removed', secretsOf(archived));
  return everyone;
});
