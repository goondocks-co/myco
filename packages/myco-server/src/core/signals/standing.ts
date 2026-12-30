import type { SignalFacts, SignalKind, SignalStanding } from '@goondocks/myco-shared/signals';
import type { SignalDeclaration, SignalRepair } from './contract.js';

type Decided<K extends SignalKind> = Pick<SignalDeclaration<K>, 'repair' | 'step'>;

/** Whether Myco's own repair still has its chance, and until when where time alone ends that. */
function repairing<K extends SignalKind>({ tried, limit }: SignalRepair<K>, facts: SignalFacts[K], now: number): { until: number | null } | null {
  const held = tried(facts);
  if (held === null) return null;
  if (typeof limit === 'string') return { until: null };
  if ('tries' in limit) return held.tries !== null && held.tries >= limit.tries ? null : { until: null };
  const until = held.since === null ? null : held.since + limit.ms;
  return until !== null && until <= now ? null : { until };
}

/** How one open signal stands: Myco's own repair goes before a person's step until it has had its chance, and one with neither is only told. */
export function standingOf<K extends SignalKind>({ repair, step }: Decided<K>, facts: SignalFacts[K], now: number): SignalStanding {
  if (repair !== undefined && repairing(repair, facts, now) !== null) return { standing: 'repairing' };
  const taken = typeof step === 'function' ? step(facts) : step ?? null;
  return taken === null ? { standing: 'noted' } : { standing: 'needs_person', step: taken };
}

/** When Myco's own repair of an open signal is handed over by time alone, or null where it is not. */
export const handedOverAt = <K extends SignalKind>({ repair }: Decided<K>, facts: SignalFacts[K], now: number): number | null =>
  repair === undefined ? null : repairing(repair, facts, now)?.until ?? null;
