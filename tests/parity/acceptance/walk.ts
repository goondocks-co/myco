import { matchRoute } from '@myco-server-worker/routes.js';
import { NO_OP } from '@myco-server-worker/core/tool-catalogue.js';
import { THE_SAME_EVERYWHERE, unserved, UPLOADERS_ALONE, type Case } from './cases.ts';
import { carried, differences, headersOf, mayMove, succeeded, summary, unnamed, type Answer, type Window } from './compare.ts';
import type { Coverage } from './coverage.ts';
import { confined, declaredRefusal, presents, type Persona } from './personas.ts';
import { PATH_VALUES, ROUTE_ASKS, TOOL_ASKS, type Ask, type Asked } from './values.ts';
import type { Deployment, Held } from './worlds.ts';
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
    const value = ask.path?.[name] ?? PATH_VALUES[name]?.(asked);
    if (value === undefined) throw new Error(`${entry.name} takes ${name} in its path, and values.ts gives ${name} no value`);
    return encodeURIComponent(value);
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
    : JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: entry.tool.name, arguments: { project, ...(entry.tool.op === NO_OP ? {} : { op: entry.tool.op }), ...ask.args, ...(cursor === undefined ? {} : { cursor }) } } });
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

/** One recording of a world: every read, as every persona that may send it, keyed by what was asked. */
type Recording = Map<string, Answer & { refuses?: Ask['refuses'] }>;
const key = (entry: Case, persona: Persona, index: number): string => `${entry.name}\n${persona.name}\n${index}`;

export interface Walker { target: ParityTarget; at: Deployment; now: number; cases: readonly Case[]; coverage: Coverage }
export const asking = ({ target, at, now }: Walker, persona: Persona, held: Held, project = held.projectId): Asked => ({ target, project, held, persona, at, now });

/** Reads every case about `held`, its own Project, as each persona. */
export async function record(walker: Walker, personas: readonly Persona[], held: Held): Promise<Recording> {
  const recording: Recording = new Map();
  for (const persona of personas) for (const entry of walker.cases) {
    if (!entry.reads || !presents(entry, persona)) continue;
    const asked = asking(walker, persona, held);
    for (const [index, ask] of readsOf(entry, asked).entries()) recording.set(key(entry, persona, index), { ...await read(entry, asked, ask), refuses: ask.refuses });
  }
  return recording;
}

/** A Project's own names for what it holds, its live runs by their ids alone. */
const named = (held: Held): Record<string, unknown> => ({ ...held, live: held.live.id, ...(held.work === undefined ? {} : { work: { ...held.work, runs: Object.values(held.work.runs).map(({ id }) => id) } }) });

/** Every string another Project holds that an answer about this one may not carry. */
export function secretsOf(held: Held): string[] {
  const found = new Set<string>();
  const collect = (value: unknown): void => { if (typeof value === 'string' && value.length >= 8) found.add(value); else if (value !== null && typeof value === 'object') Object.values(value).forEach(collect); };
  collect({ ...named(held), promptAt: held.promptAt.session });
  return [...found];
}

/**
 * Compares the world before another Project existed with the world after. What moved between two recordings of the first
 * world is what may move at all; a confined persona's answer moves nowhere else, and an open one's moves where the owner's does.
 */
export function compareWorlds({ cases, coverage, now }: Walker, personas: readonly Persona[], [first, second, after]: readonly [Recording, Recording, Recording], secrets: readonly string[], until: number, residual: (path: string) => boolean = () => false): void {
  const window: Window = { from: now, until };
  const owner = personas.find(({ name }) => name === 'owner');
  for (const entry of cases.filter(({ reads }) => reads)) for (const persona of personas) {
    if (!presents(entry, persona)) continue;
    const asks = [...first.keys()].filter(name => name.startsWith(`${entry.name}\n${persona.name}\n`));
    if (declaredRefusal(entry, persona)) {
      const wrong = asks.map(name => after.get(name)!).find(({ status, pages }) => !(status === 403 || status === 404 || 'refusedBy' in (pages[0] as object) || 'error' in (pages[0] as object) || (pages[0] as { code?: string }).code !== undefined));
      if (wrong !== undefined) coverage.fail(entry, persona.name, `is closed to this persona and answered ${summary(wrong)}`);
      else coverage.settle(entry, persona.name, 'refused by declaration');
      continue;
    }
    let answered = false, moved = false, ownerMoved = false;
    for (const name of asks) {
      const before = second.get(name)!, changed = after.get(name)!;
      const noise = differences(first.get(name)!, before);
      for (const [path, values] of noise) if (!mayMove(path, values, window)) coverage.fail(entry, persona.name, `${path} moved while nothing changed: ${JSON.stringify(values)}`);
      const real = [...differences(before, changed)].filter(([path, values]) => !noise.has(path) && !residual(path) && !mayMove(path, values, window));
      if (succeeded(changed)) { answered = true; coverage.succeeded(entry); }
      moved ||= real.length > 0;
      const same = owner === undefined ? undefined : name.replace(`\n${persona.name}\n`, '\nowner\n');
      ownerMoved ||= same !== undefined && after.has(same) && [...differences(second.get(same)!, after.get(same)!)].some(([path, values]) => !mayMove(path, values, window));
      if (!confined(persona)) continue;
      if (real.length > 0) coverage.fail(entry, persona.name, `moved when another Project arrived: ${real.slice(0, 3).map(([path, values]) => `${path} ${JSON.stringify(values)}`).join('; ')}`);
      const seen = carried(changed.text, secrets);
      if (seen.length > 0) coverage.fail(entry, persona.name, `carries ${JSON.stringify(seen.slice(0, 3))} of another Project`);
    }
    if (unserved(entry)) {
      const served = asks.map(name => after.get(name)!).find(({ text }) => !text.includes('not_served'));
      if (served !== undefined) { coverage.fail(entry, persona.name, `is declared not served and answered ${summary(served)}`); continue; }
      coverage.succeeded(entry); coverage.settle(entry, persona.name, 'not served'); continue;
    }
    // Every request of the case must be answered: one that is refused shows nothing, unless it is declared closed to this persona and the owner is answered.
    const refused = asks.findIndex(name => {
      const { refuses, ...answer } = after.get(name)!, mine = after.get(name.replace(`\n${persona.name}\n`, '\nowner\n'));
      return refuses?.persona === persona.name ? succeeded(answer) || !answer.text.includes(refuses.with) || mine === undefined || !succeeded(mine) : !succeeded(answer);
    });
    if (answered && refused >= 0) { coverage.fail(entry, persona.name, `request ${refused + 1} was not answered as it is declared, so it shows nothing: ${summary(after.get(asks[refused]!)!)}`); continue; }
    if (!answered) { coverage.unanswered(entry, persona.name, `never succeeded: ${asks.length === 0 ? 'nothing was asked' : summary(after.get(asks[0]!)!)}`); continue; }
    if (THE_SAME_EVERYWHERE.has(entry.name)) { if (moved) coverage.fail(entry, persona.name, 'is declared the same on every server, and moved'); coverage.settle(entry, persona.name, 'compared'); continue; }
    if (persona.name === 'owner' && entry.projects === 'set' && !moved) { coverage.unanswered(entry, 'owner', 'the mismatch control saw nothing move: the other Projects hold nothing this case reads'); continue; }
    if (!confined(persona) && persona.name !== 'owner' && entry.projects === 'set' && moved !== ownerMoved) { coverage.fail(entry, persona.name, moved ? 'moved where the owner’s answer did not' : 'did not move where the owner’s did'); continue; }
    coverage.settle(entry, persona.name, 'compared');
  }
}

/**
 * Asks one read again after a step of the scenario put another Project behind it: the owner is now told of that Project,
 * and a confined persona still is not. It is for a read nothing else in the walk can move.
 */
export async function askAgain(walker: Walker, personas: readonly Persona[], own: Held, name: string, secrets: readonly string[]): Promise<void> {
  const { cases, coverage } = walker, entry = cases.find(found => found.name === name)!;
  for (const persona of personas.filter(found => presents(entry, found))) {
    const asked = asking(walker, persona, own), answer = await read(entry, asked, readsOf(entry, asked)[0]!), seen = carried(answer.text, secrets);
    if (!succeeded(answer)) coverage.fail(entry, persona.name, `never succeeded: ${summary(answer)}`);
    else if (confined(persona) && seen.length > 0) coverage.fail(entry, persona.name, `carries ${JSON.stringify(seen.slice(0, 3))} of another Project`);
    else if (!confined(persona) && seen.length === 0) coverage.fail(entry, persona.name, 'the mismatch control saw nothing: the answer names no other Project');
    else { coverage.succeeded(entry); coverage.settle(entry, persona.name, 'compared'); }
  }
}

/** The ids a Project holds, so that an answer's echo of the one a request named is not taken for a difference. */
export function idsOf(held: Held): ReadonlySet<string> {
  const ids = new Set<string>();
  const collect = (value: unknown): void => { if (typeof value === 'string' && value.length >= 8) ids.add(value); else if (value !== null && typeof value === 'object') Object.values(value).forEach(collect); };
  collect({ ...named(held), promptAt: held.promptAt.session });
  return ids;
}

/** The Projects a request may name that the confined personas are not in. */
export interface Others { active: Held; archived: Held; never: Held }

/**
 * Reads that name other Projects. The control, who is the owner or the run that holds the Project named, is answered; a
 * confined persona that sends the same request cannot tell a Project it may not see from one that never was.
 */
export async function nameOthers(walker: Walker, personas: readonly Persona[], own: Held, others: Others, holder?: Persona): Promise<void> {
  const { cases, coverage } = walker;
  const window: Window = { from: walker.now, until: Date.now() + 90 * 86_400_000 };
  const owner = personas.find(({ name }) => name === 'owner');
  for (const entry of cases.filter(({ reads, projects, names }) => reads && projects !== 'none' && names)) {
    const about = async (persona: Persona, held: Held, project: string, index: number) => {
      const asked = asking(walker, persona, held, project), ask = readsOf(entry, asked)[index]!;
      const answer = await read(entry, asked, entry.projects === 'set' || entry.declaration.source.kind === 'oneOrServer' ? { ...ask, query: { ...ask.query, project } } : ask);
      const ids = idsOf(held), given = new Set([...ids].filter(id => JSON.stringify([pathOf(entry, asked, ask), ask]).includes(id)).concat(project));
      return { answer, plain: unnamed(answer, ids), given };
    };
    const control = owner !== undefined && presents(entry, owner) ? owner : holder;
    const asks = readsOf(entry, asking(walker, control!, own)).length, controlled: boolean[] = [];
    for (let index = 0; index < asks; index += 1) controlled.push(succeeded((await about(control!, others.active, others.active.projectId, index)).answer));
    if (!controlled.includes(true)) { coverage.fail(entry, control!.name, 'never succeeded at another Project: the mismatch control saw nothing there'); continue; }
    coverage.succeeded(entry);
    if (control === owner) coverage.settle(entry, 'owner', 'compared');
    for (const persona of personas) {
      if (persona === owner || !presents(entry, persona) || declaredRefusal(entry, persona)) continue;
      if (!confined(persona)) {
        for (let index = 0; index < asks; index += 1)
          if (controlled[index] && !UPLOADERS_ALONE.has(entry.name) && !succeeded((await about(persona, others.active, others.active.projectId, index)).answer)) coverage.fail(entry, persona.name, 'was refused at a Project where the owner was answered');
        coverage.settle(entry, persona.name, 'compared');
        continue;
      }
      for (let index = 0; index < asks; index += 1) {
        if (!controlled[index]) { coverage.fail(entry, persona.name, `request ${index + 1} never succeeded for the ${control!.name}, so a refusal of it shows nothing`); continue; }
        // The Project itself is named, and then, where a request names records, its records as if this Project held them.
        const asks = ([others.active, others.never] as const).map(held => { const asked = asking(walker, persona, held, own.projectId), ask = readsOf(entry, asked)[index]!; return JSON.stringify([pathOf(entry, asked, ask), ask]); });
        for (const place of asks[0] === asks[1] ? ['Project'] as const : ['Project', 'record'] as const) {
          const [active, archived, never] = await Promise.all((['active', 'archived', 'never'] as const).map(which => about(persona, others[which], place === 'Project' ? others[which].projectId : own.projectId, index)));
          for (const [which, { answer, plain, given }] of [['active', active!], ['archived', archived!]] as const) {
            const apart = [...differences(never!.plain, plain)].filter(([path, values]) => !mayMove(path, values, window));
            if (apart.length > 0) coverage.fail(entry, persona.name, `tells a ${place} of the ${which} Project from one that never was: ${apart.slice(0, 2).map(([path, values]) => `${path} ${JSON.stringify(values)}`).join('; ')}`);
            const seen = carried(answer.text, secretsOf(others[which]).filter(secret => !given.has(secret)));
            if (seen.length > 0) coverage.fail(entry, persona.name, `names a ${place} of the ${which} Project and is told ${JSON.stringify(seen.slice(0, 3))}`);
            if (answer.status === 401) coverage.fail(entry, persona.name, 'was not let in at all, which shows nothing about the Project it named');
          }
        }
      }
      coverage.refusedAlike(entry, persona.name);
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
/** Sends every kept cursor after the persona left the Project. Once members see only their own, none may be answered; until then each is. */
export async function replay(walker: Walker, persona: Persona, cursors: Cursors): Promise<void> {
  if (cursors.length === 0) walker.coverage.fail('cursors', persona.name, 'no paged read gave a cursor to keep');
  for (const { entry, ask, cursor, held } of cursors) {
    const answer = await send(entry, asking(walker, persona, held), ask, cursor);
    if (succeeded(answer) === confined(persona)) walker.coverage.fail(entry, persona.name, `a cursor kept from before the removal was ${confined(persona) ? 'answered' : 'refused'}: ${summary(answer)}`);
  }
}
