import { accessKey, ANYONE, boundCredential, people, runsOf } from '../acceptance/personas.ts';
import { heldByTheServer, referenceOutside, searchStartsOver } from '../acceptance/residuals.ts';
import { joiningWalk, walkReads } from '../acceptance/stage.ts';

export const joiningWalkClients = joiningWalk('clients', 'every machine, key and run read, before and after two more Projects arrive', true, async stage => {
  const { walker, own } = stage, { target, at, coverage } = walker, persons = await people(target, at), { bound, again } = await boundCredential(target);
  // The runs read first: a run's own page tells that it has read anything.
  const everyone = [runsOf(own.work!), bound, await accessKey(target, own.grant.key), ...Object.values(persons), ANYONE];
  const { active } = await walkReads(stage, everyone, again);
  for (const residual of [referenceOutside, searchStartsOver, heldByTheServer]) await coverage.residual(residual({ walker, own, hidden: active }, bound));
  return everyone;
});
