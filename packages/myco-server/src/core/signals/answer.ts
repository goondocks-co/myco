/**
 * The open signals, as every view reads them: Needs you, Health and the project pages.
 *
 * Each check is read by itself, so one that fails is named in `unavailable` and the rest still answer. An empty list with
 * nothing unavailable means there is nothing to tell.
 */
import type { Signal, SignalFacts, SignalKind, SignalsAnswer } from '@goondocks/myco-shared/signals';
import { latestDecisions } from '../../db/signals/decisions.js';
import type { MachineScope, ProjectKey } from '../../read/scope.js';
import type { ServerEnv } from '../adapters.js';
import { storageSummary } from '../storage-report.js';
import type { SignalDeclaration } from './contract.js';
import { signalReads } from './reads.js';
import { SIGNAL_KINDS, SIGNALS } from './registry.js';
import { outcomesOf, readAgainAt } from './repairs.js';
import { choicesOf, standingOf, type Decided } from './standing.js';

const written = <K extends SignalKind>(facts: SignalFacts[K], names: SignalDeclaration<K>['about'] = []): string => JSON.stringify(names.map((name) => facts[name] ?? null));
/** The name of an open signal among those of its kind, from the facts its declaration says it is about. */
const keyOf = <K extends SignalKind>(declared: SignalDeclaration<K>, facts: SignalFacts[K]): string => written(facts, declared.about);

/** One open signal as it is told: its facts, how bad it is, what it affects, how it stands and what a person may decide of it. */
export function openSignal<K extends SignalKind>(kind: K, facts: SignalFacts[K], now: number, decided?: Decided<K>, reader?: string): Signal<K> {
  const declared: SignalDeclaration<K> = SIGNALS[kind];
  const standing = standingOf(declared, facts, now, decided, reader);
  const choices = standing.standing === 'needs_person' ? choicesOf(declared, facts) : [];
  return {
    kind, key: keyOf(declared, facts), ...facts, tone: typeof declared.tone === 'function' ? declared.tone(facts) : declared.tone,
    affects: declared.affectsBy?.(facts) ?? declared.affects,
    ...((typeof declared.stops === 'function' ? declared.stops(facts) : declared.stops) ? { stops: true } : {}),
    ...(choices.length === 0 ? {} : { choices, seen: written(facts, declared.keeps) }),
    ...(choices.includes('turn_off') ? { turnsOff: declared.turnsOff!(facts)! } : {}),
    ...(decided === undefined ? {} : { decision: { choice: decided.choice, at: decided.at, ...(decided.outcome === undefined ? {} : { outcome: decided.outcome }) } }),
    ...standing,
  } as unknown as Signal<K>;
}

/** What is open, as its check found it. */
type Found = { [K in SignalKind]: { kind: K; key: string; facts: SignalFacts[K] } }[SignalKind];
const foundOf = <K extends SignalKind>(kind: K, facts: SignalFacts[K]): Found => ({ kind, key: keyOf(SIGNALS[kind], facts), facts }) as unknown as Found;

/**
 * Each open signal with the decision it follows. To a reader, a decision that cannot be read hides nothing: its signal is
 * told as if there were none. Where the answer admits a decision, `sure` has that read fail instead, so nothing starts twice.
 */
async function told(env: ServerEnv, found: readonly Found[], now: number, reader: string | undefined, sure = false): Promise<Signal[]> {
  const orElse = <T>(read: Promise<T>, instead: T): Promise<T> => sure ? read : read.catch(() => instead);
  const latest = await orElse(latestDecisions(env.db, found), []), rows = latest.filter(({ undoneAt }) => undoneAt === null);
  const outcomes = await orElse<Awaited<ReturnType<typeof outcomesOf>> | null>(outcomesOf(env, rows, now), null);
  const decided = new Map(rows.map(({ id, kind, key, choice, facts, at }) => [`${kind}:${key}`,
    { choice, at, was: facts, ...(choice === 'approve' ? { outcome: outcomes?.get(id) ?? 'unknown' as const } : {}) }]));
  const newest = new Map(latest.map(({ id, kind, key }) => [`${kind}:${key}`, id]));
  return found.map(({ kind, key, facts }) => {
    const signal = openSignal(kind, facts as never, now, decided.get(`${kind}:${key}`), reader) as unknown as Signal;
    // Whoever looked before the newest decision was made has not seen what came of it.
    return signal.seen === undefined ? signal : { ...signal, seen: JSON.stringify([signal.seen, newest.get(`${kind}:${key}`) ?? null]) };
  });
}

/** What each kind's own check finds, told in one order; a kind without that check has nothing open. */
async function open(env: ServerEnv, check: <K extends SignalKind>(declared: SignalDeclaration<K>) => Promise<SignalFacts[K][]> | undefined, now: number, reader: string | undefined, kinds = SIGNAL_KINDS): Promise<Pick<SignalsAnswer, 'items' | 'unavailable' | 'readAgainAt'>> {
  const checked = async <K extends SignalKind>(kind: K) => (await check<K>(SIGNALS[kind]) ?? []).map((facts) => foundOf(kind, facts));
  const settled = await Promise.allSettled(kinds.map((kind) => checked(kind)));
  const items = await told(env, settled.flatMap((read) => read.status === 'fulfilled' ? read.value : []), now, reader);
  return {
    items,
    unavailable: kinds.flatMap((kind, i) => settled[i]!.status === 'rejected' ? [{ kind, affects: SIGNALS[kind].affects }] : []),
    readAgainAt: readAgainAt(items.flatMap(({ decision }) => decision?.outcome ?? []), now),
  };
}

/** What is open of one kind, each with the facts it was told from, for a decision to be admitted by. */
export async function openOf<K extends SignalKind>(env: ServerEnv, kind: K, now: number, reader: string): Promise<Array<{ facts: SignalFacts[K]; signal: Signal<K> }>> {
  const machines: MachineScope = OWNED_KINDS.includes(kind) ? { all: false, memberId: reader } : { all: true };
  const facts = await SIGNALS[kind].check(signalReads(env, now, machines)) as SignalFacts[K][];
  const signals = await told(env, facts.map((of) => foundOf(kind, of)), now, reader, true);
  return facts.map((of, i) => ({ facts: of, signal: signals[i] as unknown as Signal<K> }));
}

/** Every signal open on this Deployment, as the administrator who reads them is asked about them. */
export async function readSignals(env: ServerEnv, now: number, reader?: string): Promise<SignalsAnswer> {
  const reads = signalReads(env, now);
  return { ...await open(env, (declared) => declared.check(reads), now, reader), storage: await reads.storage().then(storageSummary, () => null) };
}

/** What is open for one Project, of the kinds its own pages tell of. */
export async function readProjectSignals(env: ServerEnv, scope: ProjectKey, now: number, reader: string): Promise<SignalsAnswer> {
  const reads = signalReads(env, now);
  return { ...await open(env, (declared) => declared.checkProject?.(reads, scope), now, reader), storage: null };
}

/** The kinds that can be a person's own. */
export const OWNED_KINDS = SIGNAL_KINDS.filter((kind) => SIGNALS[kind].whose !== undefined);
/** What is open on one person's own machines, and nothing of anyone else's. */
export async function readOwnSignals(env: ServerEnv, memberId: string, now: number): Promise<SignalsAnswer> {
  const reads = signalReads(env, now, { all: false, memberId });
  const own = async <K extends SignalKind>({ check, whose }: SignalDeclaration<K>) => (await check(reads)).filter((facts) => whose!(facts) === memberId);
  return { ...await open(env, own, now, memberId, OWNED_KINDS), storage: null };
}
