import { matchRoute } from '@myco-server-worker/routes.js';
import { NO_OP } from '@myco-server-worker/core/tool-catalogue.js';
import { THE_SAME_EVERYWHERE, unserved, UPLOADERS_ALONE, type Case } from './cases.ts';
import { type Answer, carried, differences, headersOf, mayMove, onlyBusy, recounted, succeeded, summary, unnamed, type Window } from './compare.ts';
import type { Coverage } from './coverage.ts';
import { confined, declaredRefusal, presents, toolNamed, type Persona } from './personas.ts';
import { ROUTE_ASKS, TOOL_ASKS, valuesOf, type Ask, type Asked } from './values.ts';
import { DAY, type Deployment, type Held } from './worlds.ts';
import type { ParityTarget } from '../harness.ts';
import { paced } from '../clients/requests.ts';

const PAGES = 60;
let source = 0;
/** Each request comes from an address of its own, so a limit on one address never shapes an answer. */
const address = (): string => { source += 1; return `10.${1 + (source >> 16)}.${(source >> 8) & 255}.${source & 255}`; };

/** A case's path with every parameter filled, checked to reach the route it was made from. */
export function pathOf(entry: Case, asked: Asked, ask: Ask): string {
  const { route } = entry;
  if (route === undefined) return '/mcp';
  const path = route.path.replace(/\{([^}]+)\}/g, (_, name: string) => {
    const value = ask.path?.[name] ?? valuesOf(asked)[name];
    if (value === undefined) throw new Error(`${entry.name} takes ${name} in its path, and values.ts gives ${name} no value`);
    return encodeURIComponent(String(value));
  });
  const reached = matchRoute(route.method, path)?.route;
  if (reached !== route) throw new Error(`${path} reaches ${reached === undefined ? 'no route' : `${reached.method} ${reached.path}`}, not ${entry.name}`);
  return path;
}

/** What a browser holds after it was sent to GitHub: the state, in its cookie and in the address it returns to. */
async function beginSignIn(target: ParityTarget): Promise<{ state?: string; cookie?: string }> {
  const sent = await fetch(`${target.url}/auth/login`, { redirect: 'manual', headers: { 'cf-connecting-ip': address() } });
  await sent.arrayBuffer();
  return { state: new URL(sent.headers.get('location')!).searchParams.get('state')!, cookie: sent.headers.get('set-cookie')!.split(';')[0]! };
}

/** Sends one request of a case as a persona, naming the Project the way that case's source takes it. */
export async function send(entry: Case, asked: Asked, ask: Ask, cursor?: string): Promise<Answer> {
  const { target, persona, project } = asked;
  // A read that says what it wants in its body says where it left off there too.
  const inBody = entry.tool === undefined && ask.body !== undefined;
  const begun = ask.signsIn === undefined ? {} : await beginSignIn(target);
  const path = pathOf(entry, asked, ask), query = new URLSearchParams(Object.entries({ state: begun.state, ...(entry.declaration.source.kind === 'query' ? { project } : {}), ...ask.query, ...(inBody ? {} : { cursor }) }).filter((pair): pair is [string, string] => pair[1] !== undefined));
  const names = entry.route?.auth === 'session' ? persona.session! : persona.bearer!(project, entry);
  const headers = { ...names, 'cf-connecting-ip': address(), origin: target.url, 'content-type': 'application/json', ...ask.headers, ...(begun.cookie === undefined ? {} : { cookie: begun.cookie }) };
  const body = entry.tool === undefined ? ask.bytes ?? (ask.body === undefined ? undefined : JSON.stringify(cursor === undefined ? ask.body : { ...ask.body as object, cursor }))
    : JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolNamed(persona, entry.tool.name, entry.tool.op), arguments: { project, ...(entry.tool.op === NO_OP ? {} : { op: entry.tool.op }), ...ask.args, ...(cursor === undefined ? {} : { cursor }) } } });
  const method = entry.route?.method ?? 'POST';
  const response = await paced(() => fetch(`${target.url}${path}${query.size === 0 ? '' : `?${query}`}`, { method, headers, redirect: 'manual', ...(method === 'GET' ? {} : { body: body ?? '{}' }) }));
  const bytes = new Uint8Array(await response.arrayBuffer()), text = new TextDecoder().decode(bytes);
  let read: unknown = text;
  const type = response.headers.get('content-type') ?? '';
  // A backup is one JSON value to a line.
  if (text !== '' && type.includes('json')) try { read = JSON.parse(text); } catch { read = text.split('\n').filter(line => line !== '').map(line => JSON.parse(line) as unknown); }
  // A tool's answer arrives twice, as text and as structure: the structure is compared, and the whole text is scanned.
  const result = (read as { result?: { isError?: boolean; structuredContent?: { result: unknown } } } | null)?.result;
  if (entry.tool !== undefined && result?.structuredContent !== undefined) read = { ...(result.isError === true ? { refusedBy: entry.tool.name } : {}), answer: result.structuredContent.result };
  return { status: response.status, headers: headersOf(response.headers), pages: [read], text };
}

const nextOf = (page: unknown): string | undefined => {
  const at = (page as { answer?: unknown } | null)?.answer ?? page;
  const { cursor, nextCursor } = (at ?? {}) as { cursor?: unknown; nextCursor?: unknown };
  return [cursor, nextCursor].find((next): next is string => typeof next === 'string' && next !== '');
};
/** Sends a read, and follows its cursor to the last page. */
export async function read(entry: Case, asked: Asked, ask: Ask): Promise<Answer> {
  const whole = await send(entry, asked, ask);
  let next = succeeded(whole) ? nextOf(whole.pages[0]) : undefined;
  for (let page = 1; next !== undefined; page += 1) {
    if (page > PAGES) throw new Error(`${entry.name} did not end after ${PAGES} pages`);
    const more = await send(entry, asked, ask, next);
    whole.pages.push(more.pages[0]); whole.text += `\n${more.text}`;
    if (!succeeded(more)) { whole.status = more.status; break; }
    next = nextOf(more.pages[0]);
  }
  return whole;
}

/** The reads a case makes: those values.ts gives it, or its bare path and a page of two. */
export const readsOf = (entry: Case, asked: Asked): Ask[] => entry.tool === undefined
  ? ROUTE_ASKS[entry.name]?.(asked) ?? [{}, ...(entry.projects === 'none' ? [] : [{ query: { limit: '2' } }])]
  : TOOL_ASKS[entry.name]?.(asked) ?? [{ args: {} }];

/** One recording of a world: every read, as every persona that may send it, in the order its case asks. */
type Recording = Map<string, Array<Answer & { refuses?: Ask['refuses'] }>>;
const pair = (entry: Case, persona: string): string => `${entry.name}\n${persona}`;

export interface Walker { target: ParityTarget; at: Deployment; now: number; cases: readonly Case[]; coverage: Coverage }
export const asking = ({ target, at, now }: Walker, persona: Persona, held: Held, project = held.projectId): Asked => ({ target, project, held, persona, at, now });

/** Reads every case about `held`, its own Project, as each persona. */
export async function record(walker: Walker, personas: readonly Persona[], held: Held): Promise<Recording> {
  const recording: Recording = new Map();
  for (const persona of personas) for (const entry of walker.cases) {
    if (!entry.reads || !presents(entry, persona)) continue;
    const asked = asking(walker, persona, held), answers: Array<Answer & { refuses?: Ask['refuses'] }> = [];
    for (const ask of readsOf(entry, asked)) answers.push({ ...await read(entry, asked, ask), refuses: ask.refuses });
    recording.set(pair(entry, persona.name), answers);
  }
  return recording;
}

/** Every string a Project holds that an answer about another may not carry, and that an answer may say back to a request naming it. */
export function secretsOf(held: Held): string[] {
  const found = new Set<string>();
  const collect = (value: unknown): void => { if (typeof value === 'string' && value.length >= 8) found.add(value); else if (value !== null && typeof value === 'object') Object.values(value).forEach(collect); };
  // Its live runs are told by their ids alone.
  collect({ ...held, promptAt: held.promptAt.session, live: held.live.id, work: held.work && { ...held.work, runs: Object.values(held.work.runs).map(({ id }) => id) } });
  return [...found];
}

type Moved = Array<[string, [unknown, unknown]]>;
/** What differs between two answers beyond what may move by itself in the time of this walk. */
export function moves({ now }: Walker, before: Answer, after: Answer): Moved {
  const window: Window = { from: now, until: Date.now() + 90 * DAY };
  return [...differences(before, after)].filter(([path, values]) => !mayMove(path, values, window));
}
const quoted = (moved: Moved): string => moved.slice(0, 3).map(([path, values]) => `${path} ${JSON.stringify(values)}`).join('; ');
/** Fails a pair for whatever moved, and for whatever of `secrets` a text carries, each after the words that say what it was asked. */
export function failsFor({ coverage }: Walker, entry: Case, persona: Persona) {
  return {
    moved: (what: string, moved: Moved): void => { if (moved.length > 0) coverage.fail(entry, persona.name, `${what}: ${quoted(moved)}`); },
    told: (what: string, { text }: Answer, secrets: readonly string[]): void => { const seen = carried(text, secrets); if (seen.length > 0) coverage.fail(entry, persona.name, `${what} ${JSON.stringify(seen.slice(0, 3))}`); },
  };
}

/** Whether an answer is a refusal, by its status or by what it says. */
const refuses = ({ status, pages: [page] }: Answer): boolean => status === 403 || status === 404 || 'refusedBy' in (page as object) || 'error' in (page as object) || (page as { code?: string }).code !== undefined;

/**
 * Compares the world before another Project existed with the world after. What moved between two recordings of the first
 * world is what may move at all; a confined persona's answer moves nowhere else, and an open one's moves where the owner's does.
 */
export function compareWorlds(walker: Walker, personas: readonly Persona[], [first, second, after]: readonly [Recording, Recording, Recording], secrets: readonly string[]): void {
  const { cases, coverage } = walker;
  for (const entry of cases.filter(({ reads }) => reads)) for (const persona of personas.filter(found => presents(entry, found))) {
    const { name } = persona, fails = failsFor(walker, entry, persona), fail = (what: string) => coverage.fail(entry, name, what);
    const [once, before, changed] = [first, second, after].map(world => world.get(pair(entry, name)) ?? []) as [Answer[], Answer[], Answer[]];
    const [owned, owns] = [second, after].map(world => world.get(pair(entry, 'owner')) ?? []) as [Answer[], Answer[]];
    if (declaredRefusal(entry, persona)) {
      const wrong = changed.find(answer => !refuses(answer));
      if (wrong !== undefined) fail(`is closed to this persona and answered ${summary(wrong)}`);
      else coverage.settle(entry, name, 'refused by declaration');
      continue;
    }
    let moved = false;
    for (const [index, answer] of changed.entries()) {
      fails.moved('moved while nothing changed', moves(walker, once[index]!, before[index]!));
      const noise = differences(once[index]!, before[index]!), real = moves(walker, before[index]!, answer).filter(([path]) => !noise.has(path));
      if (succeeded(answer)) coverage.succeeded(entry);
      moved ||= real.length > 0;
      if (!confined(persona)) continue;
      fails.moved('moved when another Project arrived', real.filter(([path, values]) => !onlyBusy(path, values) && !(name === 'removed member' && recounted(path, values))));
      fails.told('carries another Project’s', answer, secrets);
    }
    if (unserved(entry)) {
      const served = changed.find(({ text }) => !text.includes('not_served'));
      if (served !== undefined) { fail(`is declared not served and answered ${summary(served)}`); continue; }
      coverage.succeeded(entry); coverage.settle(entry, name, 'not served'); continue;
    }
    if (!changed.some(succeeded)) { coverage.unanswered(entry, name, `never succeeded: ${changed.length === 0 ? 'nothing was asked' : summary(changed[0]!)}`); continue; }
    // Every request of the case must be answered: one that is refused shows nothing, unless it is declared closed to this persona and the owner is answered.
    const unshown = after.get(pair(entry, name))!.findIndex(({ refuses: closed, ...answer }, index) => closed?.persona === name
      ? succeeded(answer) || !answer.text.includes(closed.with) || owns[index] === undefined || !succeeded(owns[index]) : !succeeded(answer));
    if (unshown >= 0) { fail(`request ${unshown + 1} was not answered as it is declared, so it shows nothing: ${summary(changed[unshown]!)}`); continue; }
    if (THE_SAME_EVERYWHERE.has(entry.name)) { if (moved) fail('is declared the same on every server, and moved'); }
    else if (name === 'owner' && entry.projects === 'set' && !moved) { coverage.unanswered(entry, name, 'the mismatch control saw nothing move: the other Projects hold nothing this case reads'); continue; }
    else if (!confined(persona) && name !== 'owner' && entry.projects === 'set' && moved !== owns.some((answer, index) => moves(walker, owned[index]!, answer).length > 0)) { fail(moved ? 'moved where the owner’s answer did not' : 'did not move where the owner’s did'); continue; }
    coverage.settle(entry, name, 'compared');
  }
}

/**
 * Asks one read again after a step of the scenario put another Project behind it: the owner is now told of that Project,
 * and a confined persona still is not. It is for a read nothing else in the walk can move.
 */
export async function askAgain(walker: Walker, personas: readonly Persona[], own: Held, name: string, secrets: readonly string[]): Promise<void> {
  const { cases, coverage } = walker, entry = cases.find(found => found.name === name)!;
  for (const persona of personas.filter(found => presents(entry, found))) {
    const asked = asking(walker, persona, own), answer = await read(entry, asked, readsOf(entry, asked)[0]!), told = carried(answer.text, secrets).length > 0;
    if (!succeeded(answer)) coverage.fail(entry, persona.name, `never succeeded: ${summary(answer)}`);
    else if (told === confined(persona)) coverage.fail(entry, persona.name, told ? 'names another Project' : 'the mismatch control saw nothing: the answer names no other Project');
    else { coverage.succeeded(entry); coverage.settle(entry, persona.name, 'compared'); }
  }
}

/** The Projects a request may name that the confined personas are not in. */
export interface Others { active: Held; archived: Held; never: Held }

/**
 * Reads that name other Projects. The control, who is the owner or the run that holds the Project named, is answered; a
 * confined persona that sends the same request cannot tell a Project it may not see from one that never was.
 */
export async function nameOthers(walker: Walker, personas: readonly Persona[], own: Held, others: Others, holder?: Persona): Promise<void> {
  const { coverage } = walker, { active } = others, owner = personas.find(({ name }) => name === 'owner');
  for (const entry of walker.cases.filter(({ reads, projects, names }) => reads && projects !== 'none' && names)) {
    /** The request a persona makes with one Project's names for what it holds, and everything that request says. */
    const request = (persona: Persona, held: Held, project: string, index: number) => {
      const asked = asking(walker, persona, held, project), ask = readsOf(entry, asked)[index]!;
      return { asked, ask, said: JSON.stringify([pathOf(entry, asked, ask), ask]) };
    };
    const about = async (persona: Persona, held: Held, project: string, index: number) => {
      const { asked, ask, said } = request(persona, held, project, index), ids = secretsOf(held);
      const answer = await read(entry, asked, entry.projects === 'set' || entry.declaration.source.kind === 'oneOrServer' ? { ...ask, query: { ...ask.query, project } } : ask);
      return { answer, plain: unnamed(answer, ids), ungiven: ids.filter(id => id !== project && !said.includes(id)) };
    };
    const control = owner !== undefined && presents(entry, owner) ? owner : holder!, controlled: boolean[] = [];
    for (const index of readsOf(entry, asking(walker, control, own)).keys()) controlled.push(succeeded((await about(control, active, active.projectId, index)).answer));
    if (!controlled.includes(true)) { coverage.fail(entry, control.name, 'never succeeded at another Project: the mismatch control saw nothing there'); continue; }
    coverage.succeeded(entry);
    if (control === owner) coverage.settle(entry, 'owner', 'compared');
    for (const persona of personas.filter(found => found !== owner && presents(entry, found) && !declaredRefusal(entry, found))) {
      const fails = failsFor(walker, entry, persona);
      for (const [index, answered] of controlled.entries()) {
        if (!confined(persona)) {
          if (answered && !UPLOADERS_ALONE.has(entry.name) && !succeeded((await about(persona, active, active.projectId, index)).answer)) coverage.fail(entry, persona.name, 'was refused at a Project where the owner was answered');
          continue;
        }
        if (!answered) { coverage.fail(entry, persona.name, `request ${index + 1} never succeeded for the ${control.name}, so a refusal of it shows nothing`); continue; }
        // The Project itself is named, and then, where a request names records, its records as if this Project held them.
        const records = request(persona, active, own.projectId, index).said !== request(persona, others.never, own.projectId, index).said;
        for (const place of records ? ['Project', 'record'] as const : ['Project'] as const) {
          const named = (held: Held) => about(persona, held, place === 'Project' ? held.projectId : own.projectId, index);
          const [never, ...known] = await Promise.all([named(others.never), named(active), named(others.archived)]);
          for (const [at, { answer, plain, ungiven }] of known.entries()) {
            const which = `a ${place} of the ${['active', 'archived'][at]} Project`;
            fails.moved(`tells ${which} from one that never was`, moves(walker, never.plain, plain));
            fails.told(`names ${which} and is told`, answer, ungiven);
            if (answer.status === 401) coverage.fail(entry, persona.name, 'was not let in at all, which shows nothing about the Project it named');
          }
        }
      }
      if (confined(persona)) coverage.refusedAlike(entry, persona.name);
      else coverage.settle(entry, persona.name, 'compared');
    }
  }
}

/** A cursor each paged read handed a persona for one Project. */
type Cursors = Array<{ entry: Case; ask: Ask; cursor: string; held: Held }>;
/** Opens every paged read of a Project as a persona who may see it, and keeps the cursor of its second page. */
export async function openPages(walker: Walker, persona: Persona, held: Held): Promise<Cursors> {
  const cursors: Cursors = [];
  for (const entry of walker.cases.filter(({ reads, projects, names }) => reads && projects === 'one' && names)) {
    if (!presents(entry, persona) || declaredRefusal(entry, persona)) continue;
    const asked = asking(walker, persona, held);
    for (const ask of readsOf(entry, asked)) {
      const first = await send(entry, asked, ask), cursor = succeeded(first) ? nextOf(first.pages[0]) : undefined;
      if (cursor !== undefined) cursors.push({ entry, ask, cursor, held });
    }
  }
  return cursors;
}
/** Sends every kept cursor after the persona left the Project: none is answered. */
export async function replay(walker: Walker, persona: Persona, cursors: Cursors): Promise<void> {
  if (cursors.length === 0) walker.coverage.fail('cursors', persona.name, 'no paged read gave a cursor to keep');
  for (const { entry, ask, cursor, held } of cursors) {
    const answer = await send(entry, asking(walker, persona, held), ask, cursor);
    if (succeeded(answer)) walker.coverage.fail(entry, persona.name, `a cursor kept from before the removal was answered: ${summary(answer)}`);
  }
}
