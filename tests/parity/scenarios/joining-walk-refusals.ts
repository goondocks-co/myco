import { expect } from 'bun:test';
import type { ParityScenario } from '../harness.ts';
import { casesOf } from '../acceptance/cases.ts';
import { Coverage } from '../acceptance/coverage.ts';
import { accessKey, addTo, ANYONE, boundCredential, people, presents, runsOf, type Persona } from '../acceptance/personas.ts';
import { heldAddress, projectCeiling, sandboxed, stillOwed } from '../acceptance/gaps.ts';
import { storesNothing } from '../acceptance/races.ts';
import { walkWrites } from '../acceptance/storing.ts';
import { deploymentOf, embedding, fill, neverHeld, TASKS, working } from '../acceptance/worlds.ts';
import { createProject, owner as asOwner } from '../clients/requests.ts';
import { memberHeadersFor } from '../harness.ts';

const DAY = 86_400_000;
/** The statement that stores each raced write's rows. */
const ROWS = { 'POST /api/harness/dispatch': 'INTO agent_runs', 'myco_spores save': 'INTO spores', 'POST /events': 'INTO events' } as const;

export const joiningWalkRefusals: ParityScenario = {
  name: 'joining walk: every write, refused alike where a Project is not the caller’s and leaving every row as it was',
  dedicated: { cloudflare: { embeddingFixture: true }, sqliteVec: true, stopRace: true, timeoutMs: 360_000 },
  async run(target) {
    const now = Date.now();
    const stop = await embedding(target);
    try {
      const at = await deploymentOf(target, 2 * TASKS.length + 1);
      const own = await fill(target, target.projectId, { word: `alpha${crypto.randomUUID().slice(0, 8)}`, count: 3, at: now - 3_600_000, repository: 'example/map' }, at);
      own.work = await working(target, own, at);
      const { owner, administrator, member, removed } = await people(target, at), { bound } = await boundCredential(target);
      const word = `hidden${crypto.randomUUID().slice(0, 8)}`, others = [`p-${crypto.randomUUID()}`, `p-${crypto.randomUUID()}`] as const;
      for (const id of others) expect((await createProject(target, id, `Project ${word}`)).status).toBe(201);
      const active = await fill(target, others[0], { word, count: 3, at: now - 20 * DAY, agent: 'codex', repository: 'example/source' }, at);
      active.work = await working(target, active, at);
      const archived = await fill(target, others[1], { word: `${word}old`, count: 3, at: now - 40 * DAY, repository: 'example/repo' }, at);
      expect((await asOwner(target, `/api/projects/${others[1]}/archive`, { method: 'POST', body: '{}' })).status).toBe(200);
      const sender = (name: 'runner' | 'telemetry sender', token: string): Persona => ({ ...ANYONE, name, kinds: [name === 'runner' ? 'runner' : 'telemetry'], bearer: projectId => memberHeadersFor(token, projectId) });
      const everyone = [bound, await accessKey(target, own.grant.key, 0), runsOf(own.work), owner, administrator, member, sender('runner', at.worker.token), sender('telemetry sender', at.telemetryKey),
        { ...ANYONE, kinds: ['enrollment', 'runner-registration'] as const }];
      const cases = casesOf('refusals'), coverage = new Coverage(cases);
      const walker = { target, at, now, cases, coverage }, sandbox = { walker, own, active, archived, bound };
      // The removed member belongs to the other Project again each time, and leaves it in front of the write.
      const leaving = async () => { await addTo(target, removed.own.memberId, active.projectId); return { persona: removed, ends: { change: 'remove' as const, memberId: removed.own.memberId, projectId: active.projectId } }; };
      for (const [held, subject, writes] of [[active, leaving, ['POST /api/harness/dispatch', 'myco_spores save', 'POST /events']], [own, sandboxed(sandbox), ['myco_spores save', 'POST /events']]] as const)
        for (const name of writes) await coverage.race(storesNothing({ walker, name, statement: ROWS[name], held, subject }));
      await coverage.residual(heldAddress(sandbox));
      await stillOwed(sandbox);
      coverage.settle(cases.find(({ name }) => name === 'POST /members/projects/resolve')!, 'bound credential', 'owed to commit 8');
      await walkWrites(walker, everyone, { own, others: { active, archived, never: neverHeld(active) }, holder: runsOf(active.work) });
      await coverage.residual(projectCeiling(sandbox));
      coverage.finish('refusals', entry => everyone.filter(persona => presents(entry, persona)).map(({ name }) => name));
    } finally { stop(); }
  },
};
