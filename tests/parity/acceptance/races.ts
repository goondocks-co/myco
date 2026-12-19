import { expect } from 'bun:test';
import type { Standing } from '../owner-review/stop-race.ts';
import { succeeded, summary, type Answer } from './compare.ts';
import { standing, type Persona } from './personas.ts';
import { moved, rowsOf } from './storing.ts';
import { asking, send, type Walker } from './walk.ts';
import { settleSignIns, type Held } from './worlds.ts';
import { WRITES } from './writes.ts';

/** Someone who may write to a Project, and the change that ends it. */
export interface Subject { persona: Persona; ends: Standing }
interface Race {
  walker: Walker;
  /** The write, by its route or operation, and the statement the change lands in front of: after the decision, before the rows. */
  name: string;
  statement: string;
  held: Held;
  /** Someone in good standing each time it is asked. */
  subject: () => Promise<Subject>;
  headers?: Record<string, string>;
}

const tables = (rows: readonly string[]): string[] => [...new Set(rows.map(row => row.split(' ')[0]!))].sort();

/** Sends the write while its sender's standing ends in front of its rows. The rows that moved are those of the write alone. */
export async function raced({ walker, name, statement, held, subject, headers }: Race): Promise<{ answer: Answer; stored: string[] }> {
  const { target, cases } = walker, entry = cases.find(found => found.name === name)!, { needs, ask } = WRITES[name]!;
  await settleSignIns(target);
  // What the change writes by itself is not the write's.
  const alone = await subject(), still = await rowsOf(target);
  await standing(target, alone.ends);
  const own = new Set(tables(moved(still, await rowsOf(target))));
  expect(own.size).toBeGreaterThan(0);

  const { persona, ends } = await subject(), at = asking(walker, persona, held), needed = await needs?.(at) ?? {}, request = await ask(at, needed), before = await rowsOf(target);
  expect((await fetch(`${target.url}/__parity/stop-race/arm`, { method: 'POST', body: JSON.stringify({ memberId: persona.own.memberId, write: statement, standing: ends }) })).status).toBe(200);
  const answer = await send(entry, at, { ...request, headers: { ...request.headers, ...headers } });
  expect({ name, race: await (await fetch(`${target.url}/__parity/stop-race/status`)).json() as unknown }).toEqual({ name, race: { fired: true, armed: false } });
  return { answer, stored: moved(before, await rowsOf(target)).filter(row => !own.has(row.split(' ')[0]!)) };
}

/** A write whose sender stopped belonging to the Project after it was let in, and before it stored anything, is refused and stores nothing. */
export async function storesNothing(race: Race): Promise<void> {
  const { answer, stored } = await raced(race);
  expect({ name: race.name, succeeded: succeeded(answer) ? summary(answer) : false, stored }).toEqual({ name: race.name, succeeded: false, stored: [] });
}
