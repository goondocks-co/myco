/**
 * What declares a signal. Each kind is declared once, by the area it concerns under `declared/`, and answers for itself:
 * how it is checked, what it affects, how bad it is, how long Myco repairs it by itself and which step ends it otherwise.
 * `standing.ts` decides from that how it stands, `registry.ts` holds every declaration, and `answer.ts` reads them all.
 *
 * To add a signal: name its facts in `SignalFacts` (`@goondocks/myco-shared/signals`), declare it here in its area, and
 * give it words in the dashboard's `features/signals`. The types refuse a kind that lacks any of the three.
 */
import type { HealthLine, SignalFacts, SignalKind, SignalStep, SignalTone } from '@goondocks/myco-shared/signals';
import type { SignalReads } from './reads.js';

/**
 * Myco's own repair of a signal. The part that owns the repair runs it, spaces its tries and records them; what is said
 * here is only how far it has come and when it counts as not working.
 */
export interface SignalRepair<K extends SignalKind> {
  /** The tries so far, from the facts; null once nothing tries any more, or where nothing ever did for this one. */
  tried(facts: SignalFacts[K]): RepairTried | null;
  /**
   * When it is handed to a person although it may go on: after this many tries, or this long since the first. `owner`
   * where the part that repairs it counts its own tries and stops, and `never` where no one could do anything about it.
   */
  limit: { tries: number } | { ms: number } | 'owner' | 'never';
}

/** How long a repair that goes on by itself is given before a person is asked: a passing fault, or a provider's bad day, ends within it. */
export const REPAIR_CHANCE_MS = 24 * 60 * 60_000;

export interface RepairTried {
  /** Tries in a row that did not end it; null where they are not counted. */
  tries: number | null;
  since: number | null;
}

export interface SignalDeclaration<K extends SignalKind> {
  /** Every open signal of this kind, read from current state: one whose cause is gone is not among them. */
  check(read: SignalReads): Promise<SignalFacts[K][]>;
  /** When one may open by time alone, with nothing stored to announce it: an open page reads the signals again then. */
  opensAt?(read: SignalReads): Promise<number | null>;
  /** The line of Health it bears on, or null where it is told elsewhere. */
  affects: HealthLine | null;
  /** The line one signal bears on, where that depends on its facts; `affects` then says it for a check that could not be read. */
  affectsBy?(facts: SignalFacts[K]): HealthLine;
  tone: SignalTone | ((facts: SignalFacts[K]) => SignalTone);
  /** Myco's own repair of it. Without this it has none. */
  repair?: SignalRepair<K>;
  /** The step that ends it where Myco does not, or no longer should alone, or null where nobody has one to take. Without this it is only told. */
  step?: SignalStep | ((facts: SignalFacts[K]) => SignalStep | null);
}

/** One declaration for each of the kinds named. */
export type Declared<K extends SignalKind> = { readonly [P in K]: SignalDeclaration<P> };
