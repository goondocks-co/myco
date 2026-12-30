import type { SignalFacts, SignalKind, SignalStanding } from '@goondocks/myco-shared/signals';
import type { SignalDeclaration } from './contract.js';

/** How one open signal stands: Myco's own repair goes before a person's step, and one with neither is only told. */
export function standingOf<K extends SignalKind>({ repairing, step }: Pick<SignalDeclaration<K>, 'repairing' | 'step'>, facts: SignalFacts[K]): SignalStanding {
  if (repairing?.(facts) === true) return { standing: 'repairing' };
  const taken = typeof step === 'function' ? step(facts) : step ?? null;
  return taken === null ? { standing: 'noted' } : { standing: 'needs_person', step: taken };
}
