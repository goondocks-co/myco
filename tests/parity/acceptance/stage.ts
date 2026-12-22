import { expect } from 'bun:test';
import { createProject, owner } from '../clients/requests.ts';
import type { ParityScenario } from '../harness.ts';
import { casesOf, type Walk } from './cases.ts';
import { Coverage } from './coverage.ts';
import { addTo, presents, removeFrom, runsOf, type Persona } from './personas.ts';
import { compareWorlds, nameOthers, openPages, record, replay, secretsOf, type Others, type Walker } from './walk.ts';
import { DAY, deploymentOf, embedding, fill, neverHeld, renew, TASKS, working, type Held } from './worlds.ts';

/** How much the Project that arrives is given. */
interface Arriving { count: number; curated?: boolean }
/** The first world of a walk, and what makes it the second: two more Projects, one of them archived, and the names of one that never was. */
export interface Stage { walker: Walker; own: Held; arrive: (arriving: Arriving) => Promise<Others> }

const unique = (word: string): string => `${word}${crypto.randomUUID().slice(0, 8)}`;

const HOUR = 3_600_000;
/** The longest a walk of the reads takes to its last recording. What fills the first world and every recording share one hour of the clock, as a read of the last hours moves when it turns. */
const RECORDED_MS = 180_000;

/** One of the three walks. With `works`, each Project that is walked has a live run of every task. The walk itself answers who took it. */
export const joiningWalk = (walk: Walk, name: string, works: boolean, taken: (stage: Stage) => Promise<readonly Persona[]>): ParityScenario => ({
  name: `joining walk: ${name}`,
  dedicated: { cloudflare: { embeddingFixture: true }, sqliteVec: true, stopRace: true, timeoutMs: 360_000 },
  async run(target) {
    // Said as it waits: the runner ends a group that prints nothing for three minutes.
    while (walk !== 'refusals' && HOUR - Date.now() % HOUR < RECORDED_MS) { console.log('joining walk: waiting for the hour to turn'); await Bun.sleep(15_000); }
    const now = Date.now(), stop = await embedding(target);
    try {
      const at = await deploymentOf(target, works ? 2 * TASKS.length + 1 : 3), cases = casesOf(walk), coverage = new Coverage(cases);
      const worked = async (held: Held): Promise<Held> => works ? { ...held, work: await working(target, held, at) } : held;
      const own = await worked(await fill(target, target.projectId, { word: unique('alpha'), count: 3, at: now - 3_600_000, repository: 'example/map' }, at));
      const arrive = async (arriving: Arriving): Promise<Others> => {
        await renew(target, at);
        const word = unique('hidden'), first = await createProject(target, `Project ${word}`), second = await createProject(target, `Project ${word}`);
        const active = await worked(await fill(target, first, { word, ...arriving, at: now - 20 * DAY, agent: 'codex', repository: 'example/source' }, at));
        const archived = await fill(target, second, { word: `${word}old`, count: 3, at: now - 40 * DAY, repository: 'example/repo' }, at);
        expect((await owner(target, `/api/projects/${second}/archive`, { method: 'POST', body: '{}' })).status).toBe(200);
        await renew(target, at);
        return { active, archived, never: neverHeld(active) };
      };
      const everyone = await taken({ walker: { target, at, now, cases, coverage }, own, arrive });
      coverage.finish(walk, entry => everyone.filter(persona => presents(entry, persona)).map(persona => persona.name));
    } finally { stop(); }
  },
});

/** Reads whose ranking or window the server keeps, which a second reader who never read before asks for as well. */
const KEPT = new Set(['myco_search', 'myco_cortex prompt_preview', 'POST /context/prompt', 'POST /context/session']);

/**
 * Every read, as everyone, before and after the other Projects arrive; then about those Projects by name. The removed member
 * reads the active one while they are in it, and sends every cursor it gave them once they are not.
 */
export async function walkReads({ walker, own, arrive }: Stage, everyone: readonly Persona[], again?: Persona): Promise<Others> {
  const { target, at, cases } = walker, removed = everyone.find(({ name }) => name === 'removed member')!;
  await renew(target, at);
  const first = await record(walker, everyone, own), second = await record(walker, everyone, own);
  const others = await arrive({ count: 7, curated: true }), { active, archived } = others;
  await addTo(target, removed.own.memberId, active.projectId);
  const cursors = await openPages(walker, removed, active);
  await removeFrom(target, removed.own.memberId, active.projectId);
  const after = await record(walker, everyone, own), secrets = [...secretsOf(active), ...secretsOf(archived)];
  compareWorlds(walker, everyone, [first, second, after], secrets);
  // An answer the server kept from the first world would hide what moved: a credential that has read nothing asks too.
  const kept = { ...walker, cases: cases.filter(({ name }) => KEPT.has(name)) };
  if (again !== undefined) compareWorlds(kept, [again], [first, second, await record(kept, [again], own)], secrets);
  await replay(walker, removed, cursors);
  await renew(target, at);
  await nameOthers(walker, everyone, own, others, active.work === undefined ? undefined : runsOf(active.work));
  return others;
}
