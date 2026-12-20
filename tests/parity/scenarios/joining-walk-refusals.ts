import { accessKey, addTo, ANYONE, boundCredential, people, runsOf, sponsorOf, type Persona } from '../acceptance/personas.ts';
import { storesNothing } from '../acceptance/races.ts';
import { heldAddress, legacyId, projectCeiling } from '../acceptance/residuals.ts';
import { demotedSandbox, endedBeforeItsNote, followsItsSponsor, leavingSandbox } from '../acceptance/sandboxes.ts';
import { joiningWalk } from '../acceptance/stage.ts';
import { walkWrites } from '../acceptance/storing.ts';
import { memberHeadersFor } from '../harness.ts';

/** The statement that stores each raced write's rows. */
const ROWS = { 'POST /api/harness/dispatch': 'INTO agent_runs', 'myco_spores save': 'INTO spores', 'POST /events': 'INTO events' } as const;

export const joiningWalkRefusals = joiningWalk('refusals', 'every write, refused alike where a Project is not the caller’s and leaving every row as it was', true, async ({ walker, own, arrive }) => {
  const { target, at, coverage } = walker, { owner, administrator, member, removed } = await people(target, at), { bound } = await boundCredential(target);
  const others = await arrive({ count: 3 }), { active } = others, sponsor = await sponsorOf(target), sandboxed = leavingSandbox(target, bound, sponsor, sponsor), demoted = demotedSandbox(target, bound, await sponsorOf(target));
  const sender = (name: 'runner' | 'telemetry sender', token: string): Persona => ({ ...ANYONE, name, kinds: [name === 'runner' ? 'runner' : 'telemetry'], bearer: projectId => memberHeadersFor(token, projectId) });
  const everyone = [bound, await accessKey(target, own.grant.key, 0), runsOf(own.work!), owner, administrator, member, sender('runner', at.worker.token), sender('telemetry sender', at.telemetryKey),
    { ...ANYONE, kinds: ['enrollment', 'runner-registration'] as const }];
  // The removed member belongs to the other Project again each time, and leaves it in front of the write.
  const ends = { change: 'remove', memberId: removed.own.memberId, projectId: active.projectId } as const;
  const leaving = async () => { await addTo(target, ends.memberId, ends.projectId); return { persona: removed, ends }; };
  for (const [held, subject, writes] of [[active, leaving, ['POST /api/harness/dispatch', 'myco_spores save', 'POST /events']], [own, sandboxed, ['myco_spores save', 'POST /events']], [own, demoted, ['myco_spores save', 'POST /events']]] as const)
    for (const name of writes) await coverage.race(storesNothing({ walker, name, statement: ROWS[name], held, subject }));
  await coverage.race(endedBeforeItsNote(walker, own, sandboxed));
  for (const persona of [bound, member]) await coverage.residual(heldAddress(walker, persona, own, others));
  const followed = await sponsorOf(target);
  await coverage.residual(followsItsSponsor(target, followed, followed, active.projectId));
  await walkWrites(walker, everyone, { own, others, holder: runsOf(active.work!) });
  await coverage.residual(legacyId(walker, everyone, own, others));
  await coverage.residual(projectCeiling(walker, member));
  return everyone;
});
