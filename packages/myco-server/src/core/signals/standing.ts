import type { RepairState, SignalChoice, SignalFacts, SignalKind, SignalStanding } from '@goondocks/myco-shared/signals';
import type { SignalChoices, SignalDeclaration, SignalEnds } from './contract.js';

/** The newest decision about a signal, unless it was taken back: when it was made, the facts it kept, and how the repair went where it was a yes. */
export interface Decided<K extends SignalKind> { choice: SignalChoice; at: number; outcome?: RepairState; was: Partial<SignalFacts[K]> }

/** Whether Myco's own repair still has its chance. */
function repairing<K extends SignalKind>(repair: NonNullable<SignalEnds<K>['repair']>, facts: SignalFacts[K], now: number): boolean {
  if ('goesOn' in repair) return repair.goesOn(facts);
  const held = 'upTo' in repair ? repair.tries(facts) : repair.since(facts);
  return held !== null && ('upTo' in repair ? held < repair.upTo : now < held + repair.lastsMs);
}

/**
 * How one open signal stands. What a person decided goes first: a repair they approved is under way, and what they left
 * is only told until it got worse. Then Myco's own repair, until it has had its chance; then a person's step. One with
 * neither is only told, and so is one whose step is another person's than the `reader`'s; without a reader, it is told as
 * its own person reads it. Where nobody holds the machine there is nobody to ask.
 */
export function standingOf<K extends SignalKind>({ repair, step, leave, whose }: SignalEnds<K> & Partial<SignalChoices<K>> & Pick<SignalDeclaration<K>, 'whose'>, facts: SignalFacts[K], now: number, decided?: Decided<K>, reader?: string): SignalStanding {
  if (decided?.choice === 'approve' && decided.outcome === 'running') return { standing: 'repairing' };
  if (decided?.choice === 'leave' && leave !== undefined && !leave.worse(facts, decided.was, decided.at)) return { standing: 'noted' };
  if (repair !== undefined && repairing(repair, facts, now)) return { standing: 'repairing' };
  const taken = typeof step === 'function' ? step(facts) : step ?? null;
  const person = whose?.(facts);
  const another = person === null || person !== undefined && reader !== undefined && person !== reader;
  return taken === null || another ? { standing: 'noted' } : { standing: 'needs_person', step: taken };
}

/** What a person may decide of a signal that needs them. */
export function choicesOf<K extends SignalKind>({ approve, leave, turnsOff }: SignalChoices<K>, facts: SignalFacts[K]): SignalChoice[] {
  return [
    ...(approve !== undefined && approve.offered?.(facts) !== false ? ['approve' as const] : []),
    ...(leave === undefined ? [] : ['leave' as const]),
    ...(turnsOff?.(facts) == null ? [] : ['turn_off' as const]),
  ];
}
