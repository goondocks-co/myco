/**
 * What declares a signal. Each kind is declared once, by the area it concerns under `declared/`, and answers for itself:
 * how it is checked, what it affects, how bad it is, how long Myco repairs it by itself and which step ends it otherwise.
 * `standing.ts` decides from that how it stands, `registry.ts` holds every declaration, and `answer.ts` reads them all.
 *
 * To add a signal: name its facts in `SignalFacts` (`@goondocks/myco-shared/signals`), declare it here in its area, and
 * give it words in the dashboard's `features/signals`. The types refuse a kind that lacks any of the three.
 */
import type { HealthLine, SignalFacts, SignalKind, SignalStep, SignalTone } from '@goondocks/myco-shared/signals';
import type { ProjectKey } from '../../read/scope.js';
import type { SignalReads } from './reads.js';

/**
 * Myco's own repair of a signal, with when it is handed to a person although it may go on. The part that owns the repair
 * runs it, spaces its tries and records them; what is said here is only how far it has come, from the facts. Null once
 * nothing tries any more, or where nothing ever did for this one.
 */
type HandedOverRepair<K extends SignalKind> =
  /** After `upTo` tries in a row that did not end it. */
  | { tries(facts: SignalFacts[K]): number | null; upTo: number }
  /** Once it has gone on for `lastsMs` since its first try. */
  | { since(facts: SignalFacts[K]): number | null; lastsMs: number };

/** One that is never handed over while it goes on: the part that owns it stops by itself, or no one could do anything about it. */
interface OwnRepair<K extends SignalKind> { goesOn(facts: SignalFacts[K]): boolean }

/** How long a repair that goes on by itself is given before a person is asked: a passing fault, or a provider's bad day, ends within it. */
export const REPAIR_CHANCE_MS = 24 * 60 * 60_000;

/** The step that ends a signal where Myco does not, or no longer should alone, or null where nobody has one to take. */
type Step<K extends SignalKind> = SignalStep | ((facts: SignalFacts[K]) => SignalStep | null);

/** What ends a signal. One without a repair or a step is only told; a repair that is handed over names the step it is handed over for. */
export type SignalEnds<K extends SignalKind> = { repair?: OwnRepair<K>; step?: Step<K> } | { repair: HandedOverRepair<K>; step: Step<K> };

export type SignalDeclaration<K extends SignalKind> = SignalEnds<K> & {
  /** Every open signal of this kind, read from current state: one whose cause is gone is not among them. */
  check(read: SignalReads): Promise<SignalFacts[K][]>;
  /** The line of Health it bears on, or null where it is told elsewhere. */
  affects: HealthLine | null;
  /** The line one signal bears on, where that depends on its facts; `affects` then says it for a check that could not be read. */
  affectsBy?(facts: SignalFacts[K]): HealthLine;
  tone: SignalTone | ((facts: SignalFacts[K]) => SignalTone);
  /** Whether what it affects does not work at all while it is open; false where not said. */
  stops?: true | ((facts: SignalFacts[K]) => boolean);
  /** What is open of it for one Project, where that Project's own pages tell of it too. */
  checkProject?(read: SignalReads, scope: ProjectKey): Promise<SignalFacts[K][]>;
};

/** One declaration for each of the kinds named. */
export type Declared<K extends SignalKind> = { readonly [P in K]: SignalDeclaration<P> };
