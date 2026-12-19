import { differences, mayMove, succeeded, summary, unnamed, carried, type Answer, type Window } from './compare.ts';
import { confined, declaredRefusal, presents, type Persona } from './personas.ts';
import { asking, idsOf, pathOf, secretsOf, send, type Others, type Walker } from './walk.ts';
import { settleSignIns, strangely, type Held } from './worlds.ts';
import type { Asked } from './values.ts';
import { inOrder, WRITES, type Needed, type Write } from './writes.ts';
import type { ParityTarget } from '../harness.ts';

type Rows = Record<string, string[]>;
/** When a key was last used is written whoever it asked about and whatever it was told. */
const heard = (row: string): string => row.replace(/"last_used_at":(\d+|null)/, '"last_used_at":"<heard>"');
async function read(target: ParityTarget): Promise<Rows> {
  const held = await (await fetch(`${target.url}/__parity/rows`)).json() as Rows;
  return { ...held, external_grants: held.external_grants!.map(heard) };
}

/** Every row the Deployment holds, once what earlier requests left to finish has finished. */
export async function rowsOf(target: ParityTarget): Promise<Rows> {
  let held = await read(target);
  for (let pass = 0; pass < 40; pass += 1) {
    const again = await read(target);
    if (moved(held, again).length === 0) return again;
    held = again;
  }
  throw new Error('the Deployment never settled');
}

/** The rows one snapshot holds and the other does not, each by its table. */
export function moved(before: Rows, after: Rows): string[] {
  return Object.keys(after).flatMap(table => {
    const left = new Set(before[table]), right = new Set(after[table]);
    return [...after[table]!.filter(row => !left.has(row)).map(row => `${table} + ${row}`), ...(before[table] ?? []).filter(row => !right.has(row)).map(row => `${table} - ${row}`)];
  });
}

/** A value with every id in it written alike: two writes that each land are given ids of their own. */
const made = (value: unknown): string => String(JSON.stringify(value)).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, '<id>');
const quoted = (rows: readonly string[]): string => `${rows.length} rows moved: ${rows.slice(0, 4).map(row => row.slice(0, 260)).join(' | ')}`;

interface Places { own: Held; others: Others; /** The other Project's own runs: the control for what only a run may send. */ holder: Persona }

/** Puts the Deployment back, after a refusal as after a success: what a request needed stays made either way. */
async function put(write: Write, at: Asked, needed: Needed, answer: Answer): Promise<void> {
  try { await write.undo?.(at, needed, answer); } catch (error) { if (succeeded(answer)) throw error; }
}

/**
 * Every write, as everyone. A confined persona names another Project and every row stays as it was, where the same request
 * sent by one who may make it stores rows; and each persona a case admits makes its own write where it belongs.
 */
export async function walkWrites(walker: Walker, personas: readonly Persona[], { own, others, holder }: Places): Promise<void> {
  const { cases, coverage, target } = walker, window: Window = { from: walker.now, until: Date.now() + 90 * 86_400_000 };
  const owner = personas.find(({ name }) => name === 'owner')!;
  for (const entry of inOrder(cases)) {
    const write = WRITES[entry.name];
    if (write === undefined) { coverage.fail(entry, 'everyone', 'writes.ts gives it no request'); continue; }
    await settleSignIns(target);
    const placed = entry.projects === 'one' && entry.names;
    const control = presents(entry, owner) ? owner : holder, sending = personas.filter(persona => presents(entry, persona));
    const about = (persona: Persona, held: Held, project = held.projectId) => asking(walker, persona, held, project);
    try {
      if (placed) {
        const { active, archived, never } = others, at = about(control, active), needed: Needed = await write.needs?.(at) ?? {}, strange = strangely(needed);
        const before = await rowsOf(target);
        for (const persona of sending.filter(found => found !== owner)) {
          if (declaredRefusal(entry, persona)) {
            const asked = about(persona, active), answer = await send(entry, asked, await write.ask(asked, needed));
            if (succeeded(answer)) coverage.fail(entry, persona.name, `is closed to this persona and answered ${summary(answer)}`);
            else coverage.settle(entry, persona.name, 'refused by declaration');
            continue;
          }
          if (!confined(persona) || write.owed) continue;
          const told: Array<{ which: string; answer: Answer; plain: Answer }> = [];
          for (const [which, held, names] of [['never', never, strange], ['active', active, needed], ['archived', { ...archived, work: never.work }, strange]] as const) {
            const asked = about(persona, held), ask = await write.ask(asked, names), answer = await send(entry, asked, ask);
            told.push({ which, answer, plain: unnamed(answer, new Set([...idsOf(held), ...Object.values(names)])) });
            if (succeeded(answer)) coverage.fail(entry, persona.name, `wrote to the ${which} Project: ${summary(answer)}`);
            if (answer.status === 401) coverage.fail(entry, persona.name, 'was not let in at all, which shows nothing about the Project it named');
            if (which === 'never') continue;
            const given = JSON.stringify([pathOf(entry, asked, ask), { ...ask, bytes: undefined }, held.projectId]);
            const seen = carried(answer.text, secretsOf(held).filter(secret => !given.includes(secret)));
            if (seen.length > 0) coverage.fail(entry, persona.name, `names the ${which} Project and is told ${JSON.stringify(seen.slice(0, 3))}`);
            const apart = [...differences(told[0]!.plain, told.at(-1)!.plain)].filter(([path, values]) => !mayMove(path, values, window));
            if (apart.length > 0) coverage.fail(entry, persona.name, `tells the ${which} Project from one that never was: ${apart.slice(0, 2).map(([path, values]) => `${path} ${JSON.stringify(values)}`).join('; ')}`);
          }
          const left = moved(before, await rowsOf(target));
          if (left.length > 0) coverage.fail(entry, persona.name, `stored something with a refused write: ${quoted(left)}`);
          if (write.counted) continue;
          // Then, where the request names records, the other Project's records as if the persona's own held them.
          const inside = about(persona, active, own.projectId), strangers = about(persona, { ...never, work: never.work }, own.projectId);
          const asks = [await write.ask(inside, needed), await write.ask(strangers, strange)] as const, records = [...idsOf(active), ...Object.values(needed)].filter(id => id.length >= 8 && id !== active.projectId);
          if (!records.some(id => JSON.stringify([pathOf(entry, inside, asks[0]), asks[0].body, asks[0].args]).includes(id))) continue;
          const quiet = await rowsOf(target), answers = [await send(entry, inside, asks[0]), await send(entry, strangers, asks[1])] as const;
          const [named, unknown] = [unnamed(answers[0], new Set([...idsOf(active), ...Object.values(needed)])), unnamed(answers[1], new Set([...idsOf(never), ...Object.values(strange)]))];
          const apart = [...differences(unknown, named)].filter(([path, values]) => !mayMove(path, values, window) && made(values[0]) !== made(values[1]));
          if (apart.length > 0) coverage.fail(entry, persona.name, `tells a record of the other Project from one that never was: ${apart.slice(0, 2).map(([path, values]) => `${path} ${JSON.stringify(values)}`).join('; ')}`);
          const reached = moved(quiet, await rowsOf(target)).filter(row => row.includes(active.projectId));
          if (reached.length > 0) coverage.fail(entry, persona.name, `moved the other Project’s rows from its own: ${quoted(reached)}`);
        }
        const answer = await send(entry, at, await write.ask(at, needed)), stored = moved(before, await rowsOf(target));
        if (!succeeded(answer)) coverage.fail(entry, control.name, `the control was refused: ${summary(answer)}`);
        else if (stored.length === 0 && !write.storesNothing) coverage.fail(entry, control.name, `the control stored nothing: ${summary(answer)}`);
        else coverage.succeeded(entry);
        await put(write, at, needed, answer);
      }
      const closed = sending.filter(persona => declaredRefusal(entry, persona)), admitted = sending.filter(persona => !closed.includes(persona) && !(write.owed && confined(persona)));
      for (const [index, persona] of admitted.entries()) {
        const at = about(persona, own), needed = await write.needs?.(at) ?? {}, ask = await write.ask(at, needed);
        // Whom the case is closed to sends the very request that succeeds a moment later.
        if (index === 0 && !placed) for (const other of closed) {
          const refused = await send(entry, about(other, own), ask);
          if (succeeded(refused)) coverage.fail(entry, other.name, `is closed to this persona and answered ${summary(refused)}`);
          else coverage.settle(entry, other.name, 'refused by declaration');
        }
        const answer = await send(entry, at, ask);
        await put(write, at, needed, answer);
        if (write.absent?.test(answer.text)) { coverage.succeeded(entry); coverage.settle(entry, persona.name, 'not served'); continue; }
        const pinned = write.refuses?.[persona.name];
        if (pinned !== undefined) {
          if (succeeded(answer) || !answer.text.includes(pinned)) coverage.fail(entry, persona.name, `is refused with ${pinned}, and answered ${summary(answer)}`);
          else coverage.settle(entry, persona.name, 'refused for what it is');
          continue;
        }
        if (!succeeded(answer)) { coverage.unanswered(entry, persona.name, `its own write was refused, so a refusal elsewhere shows nothing: ${summary(answer)}`); continue; }
        coverage.succeeded(entry);
        coverage.settle(entry, persona.name, !placed ? 'exercised' : confined(persona) ? 'stored nothing' : persona.standing === 'member' ? 'waits for commit 8' : 'exercised');
      }
    } catch (error) { coverage.fail(entry, 'everyone', `could not be walked: ${(error as Error).message.replace(/\s+/g, ' ').slice(0, 400)}`); }
  }
}
