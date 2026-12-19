import type { Case } from './cases.ts';
import type { PersonaName } from './personas.ts';

/** How one persona's use of one case may end. Anything else is a failure, by name. */
const STATES = {
  compared: 'answered, and the answer held to what that persona may see',
  'refused by declaration': 'refused, as the case declares for that persona, where the owner succeeded',
  'not served': 'answered as an operation this Deployment does not serve, to everyone alike',
  'stored nothing': 'a write naming another Project was refused alike and left every row as it was, where the owner’s own write stored rows',
  exercised: 'a write of its own, answered as the case promises',
  'refused for what it is': 'admitted by the declaration and refused with the code written beside the request, where the owner succeeded',
  'owed to commit 8': 'a gap the design hands to commit 8, held to the exact answer the server gives today',
  'waits for commit 8': 'a member’s own write naming another Project, which the server still admits',
} as const;
type State = keyof typeof STATES;

/** What the walk found, pair by pair. A pair it never settled, a case nobody succeeded at, and every failure end it. */
export class Coverage {
  private readonly pairs = new Map<string, Map<PersonaName, State>>();
  private readonly succeededAt = new Set<string>();
  private readonly failures: string[] = [];
  private readonly open = new Map<string, string>();
  private readonly alike = new Set<string>();
  private probes = 0;
  private gaps = 0;
  private races = 0;
  constructor(private readonly cases: readonly Case[]) {}

  /** A confined persona named another Project, and was told what it is told of one that never was, where the same request succeeds for the owner or the run that holds it. */
  refusedAlike(entry: Case, persona: PersonaName): void { this.alike.add(`${entry.name}\n${persona}`); }
  /** An agreed residual, held to the exact answer it may give. One that gives more throws where it is asked. */
  async residual(probe: Promise<void>): Promise<void> { await probe; this.probes += 1; }
  /** A gap the design hands to commit 8, held to the answer it gives today. */
  async gap(probe: Promise<void>): Promise<void> { await probe; this.gaps += 1; }
  /** A write whose sender's standing ended in front of its rows, which stored nothing. */
  async race(probe: Promise<void>): Promise<void> { await probe; this.races += 1; }
  succeeded(entry: Case): void { this.succeededAt.add(entry.name); }
  settle(entry: Case, persona: PersonaName, state: State): void {
    const states = this.pairs.get(entry.name) ?? new Map<PersonaName, State>();
    this.pairs.set(entry.name, states.set(persona, state));
  }
  /** A persona its own Project gave no answer: it must be answered where another Project is named, or this is why it fails. */
  unanswered(entry: Case, persona: PersonaName, why: string): void { this.open.set(`${entry.name}\n${persona}`, why); }
  fail(entry: Case | string, persona: PersonaName | 'everyone', what: string): void {
    this.failures.push(`${typeof entry === 'string' ? entry : entry.name} · ${persona}: ${what}`);
  }

  /** Every pair's state, counted. Throws with everything that failed, every case no one succeeded at and every pair left open. */
  finish(walk: string, expected: (entry: Case) => readonly PersonaName[]): Record<string, number> {
    const counts: Record<string, number> = Object.fromEntries(Object.keys(STATES).map(state => [state, 0]));
    for (const entry of this.cases) {
      const states = this.pairs.get(entry.name) ?? new Map<PersonaName, State>();
      for (const state of states.values()) counts[state]! += 1;
      if (!this.succeededAt.has(entry.name)) this.fail(entry, 'everyone', 'never exercised: no persona succeeded at it');
      for (const persona of expected(entry)) if (!states.has(persona)) this.fail(entry, persona, this.open.get(`${entry.name}\n${persona}`) ?? 'left open: the walk settled nothing for this pair');
    }
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    console.log(`WALK ${walk}: ${this.cases.length} routes and operations, ${total} pairs: ${Object.entries(counts).filter(([, count]) => count > 0).map(([state, count]) => `${count} ${state}`).join(', ')}${this.alike.size === 0 ? '' : `; ${this.alike.size} of them also named another Project and were refused alike`}; ${this.probes} residuals held to their exact answer${this.gaps === 0 ? '' : `, ${this.gaps} gaps owed to commit 8 held to today’s`}${this.races === 0 ? '' : `, ${this.races} races stored nothing`}`);
    if (this.failures.length > 0) throw new Error(`${walk}: ${this.failures.length} failures\n${[...new Set(this.failures)].join('\n')}`);
    return counts;
  }
}
