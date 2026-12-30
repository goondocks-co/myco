import type { SignalFacts, SignalKind, SignalStanding } from '@goondocks/myco-shared/signals';
import type { SignalEnds } from './contract.js';

/** Whether Myco's own repair still has its chance. */
function repairing<K extends SignalKind>(repair: NonNullable<SignalEnds<K>['repair']>, facts: SignalFacts[K], now: number): boolean {
  if ('goesOn' in repair) return repair.goesOn(facts);
  const held = 'upTo' in repair ? repair.tries(facts) : repair.since(facts);
  return held !== null && ('upTo' in repair ? held < repair.upTo : now < held + repair.lastsMs);
}

/** How one open signal stands: Myco's own repair goes before a person's step until it has had its chance, and one with neither is only told. */
export function standingOf<K extends SignalKind>({ repair, step }: SignalEnds<K>, facts: SignalFacts[K], now: number): SignalStanding {
  if (repair !== undefined && repairing(repair, facts, now)) return { standing: 'repairing' };
  const taken = typeof step === 'function' ? step(facts) : step ?? null;
  return taken === null ? { standing: 'noted' } : { standing: 'needs_person', step: taken };
}
