/**
 * What declares a signal. Each kind is declared once, by the area it concerns under `declared/`, and answers for itself:
 * how it is checked, what it affects, how bad it is, whether Myco is repairing it and which step ends it otherwise.
 * `standing.ts` decides from that how it stands, `registry.ts` holds every declaration, and `answer.ts` reads them all.
 *
 * To add a signal: name its facts in `SignalFacts` (`@goondocks/myco-shared/signals`), declare it here in its area, and
 * give it words in the dashboard's `features/signals`. The types refuse a kind that lacks any of the three.
 */
import type { HealthLine, SignalFacts, SignalKind, SignalStep, SignalTone } from '@goondocks/myco-shared/signals';
import type { SignalReads } from './reads.js';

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
  /** Whether Myco still tries to end it by itself. Without this it never does. */
  repairing?(facts: SignalFacts[K]): boolean;
  /** The step that ends it where Myco does not, or null where nobody has one to take. Without this it is only told. */
  step?: SignalStep | ((facts: SignalFacts[K]) => SignalStep | null);
}

/** One declaration for each of the kinds named. */
export type Declared<K extends SignalKind> = { readonly [P in K]: SignalDeclaration<P> };
