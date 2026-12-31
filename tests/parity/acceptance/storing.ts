import { succeeded, summary, unnamed, type Answer } from './compare.ts';
import { confined, declaredRefusal, presents, type Persona } from './personas.ts';
import { asking, failsFor, moves, pathOf, secretsOf, send, type Others, type Walker } from './walk.ts';
import { renew, settleSignIns, strangely, type Held } from './worlds.ts';
import type { Asked } from './values.ts';
import { inOrder, WRITES, type Needed, type Write } from './writes.ts';
import type { ParityTarget } from '../harness.ts';
import { WORKER_HEARTBEAT_MS } from '@myco-server-worker/constants.js';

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

/** Whether a row says that the Deployment's own search upkeep started or ended a run, whose rows are then among those that moved. */
const ofUpkeep = (row: string): boolean => row.startsWith('admission_contribution ') && row.includes('"embedding-reconcile"');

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
export async function walkWrites(walker: Walker, personas: readonly Persona[], { own, others: { active, archived, never }, holder }: Places): Promise<void> {
  const { cases, coverage, target } = walker, owner = personas.find(({ name }) => name === 'owner')!;
  let beat = 0;
  for (const entry of inOrder(cases)) {
    // The runs' own runners send their heartbeats between the cases: a wake ends a run whose lease has lapsed, and its credential with it.
    if (Date.now() - beat >= WORKER_HEARTBEAT_MS) { await renew(target, walker.at); beat = Date.now(); }
    const write = WRITES[entry.name];
    if (write === undefined) { coverage.fail(entry, 'everyone', 'writes.ts gives it no request'); continue; }
    await settleSignIns(target);
    const placed = entry.projects === 'one' && entry.names, control = presents(entry, owner) ? owner : holder;
    const sending = personas.filter(persona => presents(entry, persona)), closed = sending.filter(persona => declaredRefusal(entry, persona)), admitted = sending.filter(persona => !closed.includes(persona));
    /** Sends one request, named as its sender, the Project and the records it needed say, and keeps what it said. */
    const sends = async (persona: Persona, held: Held, needed: Needed, project = held.projectId) => {
      const asked = asking(walker, persona, held, project), ask = await write.ask(asked, needed), answer = await send(entry, asked, ask);
      return { answer, plain: unnamed(answer, [...secretsOf(held), ...Object.values(needed)]), said: JSON.stringify([pathOf(entry, asked, ask), { ...ask, bytes: undefined }, project]) };
    };
    const refuse = (persona: Persona, answer: Answer): void => {
      if (succeeded(answer)) coverage.fail(entry, persona.name, `is closed to this persona and answered ${summary(answer)}`);
      else coverage.settle(entry, persona.name, 'refused by declaration');
    };
    try {
      if (placed) {
        const at = asking(walker, control, active), needed: Needed = await write.needs?.(at) ?? {}, strange = strangely(needed);
        let before = await rowsOf(target);
        for (const persona of closed) refuse(persona, (await sends(persona, active, needed)).answer);
        // A run's own Project gives it what it was assigned, in whichever Project it names.
        const past = { ...archived, work: never.work };
        for (const persona of admitted.filter(confined)) {
          if (write.makes && persona.name === 'member') continue;
          const fails = failsFor(walker, entry, persona);
          const asks = async () => {
            const unknown = await sends(persona, never, strange), known = [['active', active, await sends(persona, active, needed)], ['archived', archived, await sends(persona, past, strange)]] as const;
            return { unknown, known, left: moved(before, await rowsOf(target)) };
          };
          let told = await asks();
          // The same requests once more, from what the upkeep left: what they store moves again.
          if (told.left.some(ofUpkeep)) { before = await rowsOf(target); told = await asks(); }
          const { unknown, known, left } = told;
          for (const [which, { answer }] of [['never', unknown] as const, ...known.map(([which, , told]) => [which, told] as const)]) {
            if (succeeded(answer)) coverage.fail(entry, persona.name, `wrote to the ${which} Project: ${summary(answer)}`);
            if (answer.status === 401) coverage.fail(entry, persona.name, 'was not let in at all, which shows nothing about the Project it named');
          }
          for (const [which, held, { answer, plain, said }] of known) {
            fails.told(`names the ${which} Project and is told`, answer, secretsOf(held).filter(secret => !said.includes(secret)));
            fails.moved(`tells the ${which} Project from one that never was`, moves(walker, unknown.plain, plain));
          }
          if (left.length > 0) coverage.fail(entry, persona.name, `stored something with a refused write: ${quoted(left)}`);
          if (write.counted) continue;
          // Then, where the request names records, the other Project's records as if the persona's own held them.
          const inside = asking(walker, persona, active, own.projectId), { path, body, args } = await write.ask(inside, needed), naming = JSON.stringify([pathOf(entry, inside, { path }), body, args]);
          if (![...secretsOf(active), ...Object.values(needed)].some(id => id.length >= 8 && id !== active.projectId && naming.includes(id))) continue;
          const quiet = await rowsOf(target), named = await sends(persona, active, needed, own.projectId), stranger = await sends(persona, never, strange, own.projectId);
          fails.moved('tells a record of the other Project from one that never was', moves(walker, stranger.plain, named.plain).filter(([, [one, other]]) => made(one) !== made(other)));
          // What it stored in its own Project is no part of what the next persona's refusals store.
          before = await rowsOf(target);
          const reached = moved(quiet, before).filter(row => row.includes(active.projectId));
          if (reached.length > 0) coverage.fail(entry, persona.name, `moved the other Project’s rows from its own: ${quoted(reached)}`);
        }
        const { answer } = await sends(control, active, needed), stored = moved(before, await rowsOf(target));
        if (!succeeded(answer)) coverage.fail(entry, control.name, `the control was refused: ${summary(answer)}`);
        else if (stored.length === 0 && !write.storesNothing) coverage.fail(entry, control.name, `the control stored nothing: ${summary(answer)}`);
        else coverage.succeeded(entry);
        await put(write, at, needed, answer);
      }
      for (const [index, persona] of admitted.entries()) {
        const at = asking(walker, persona, own), needed = await write.needs?.(at) ?? {}, ask = await write.ask(at, needed);
        // Whom the case is closed to sends the very request that succeeds a moment later.
        if (index === 0 && !placed) for (const other of closed) refuse(other, await send(entry, asking(walker, other, own), ask));
        const answer = await send(entry, at, ask), pinned = write.refuses?.[persona.name];
        await put(write, at, needed, answer);
        if (write.absent?.test(answer.text)) { coverage.succeeded(entry); coverage.settle(entry, persona.name, 'not served'); }
        else if (pinned !== undefined) {
          if (succeeded(answer) || !answer.text.includes(pinned)) coverage.fail(entry, persona.name, `is refused with ${pinned}, and answered ${summary(answer)}`);
          else coverage.settle(entry, persona.name, 'refused for what it is');
        } else if (!succeeded(answer)) coverage.unanswered(entry, persona.name, `its own write was refused, so a refusal elsewhere shows nothing: ${summary(answer)}`);
        else {
          coverage.succeeded(entry);
          coverage.settle(entry, persona.name, placed && confined(persona) && !(write.makes && persona.name === 'member') ? 'stored nothing' : 'exercised');
        }
      }
    } catch (error) { coverage.fail(entry, 'everyone', `could not be walked: ${(error as Error).message.replace(/\s+/g, ' ').slice(0, 400)}`); }
  }
}
