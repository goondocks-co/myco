/**
 * The phases of a runner's update, in the order it goes through them: who sets each, what a restart finds there, and
 * what the rest of the updater asks about it. A new phase is added here and nowhere else.
 */
interface PhaseFacts {
  /** What a person is told of it. */
  stage: 'installing' | 'checking' | 'returning';
  /** The program at the installed path: still the one from before, being replaced, or the new one. */
  program: 'before' | 'replacing' | 'new';
}

const PHASES = {
  /** Set by the runner that hands over. Nothing has changed: after a restart the helper begins anew, or the runner drops the update. */
  waiting: { stage: 'installing', program: 'before' },
  /** Set by the helper just before it replaces the program. A restart here means it is not known which one is in place: the helper puts the old one back. */
  placing: { stage: 'installing', program: 'replacing' },
  /** Set by the helper once the new program is in place. After a restart the helper starts the new runner and watches it. */
  adopted: { stage: 'checking', program: 'new' },
  /** Set by the new runner at its first answer from the server. After a restart the trial goes on with the time it had. */
  probation: { stage: 'checking', program: 'new' },
  /** Set by the helper or by the runner when the trial failed. After a restart the helper puts the old program back. */
  rollback: { stage: 'returning', program: 'replacing' },
} satisfies Record<string, PhaseFacts>;

export type RunnerUpdatePhase = keyof typeof PHASES;

/** What is known of a phase read from a record. One only a newer release knows is an update under way, of whose program nothing is said. */
export function updatePhase(phase: string): PhaseFacts | { stage: 'installing'; program: 'unknown' } {
  return Object.hasOwn(PHASES, phase) ? PHASES[phase as RunnerUpdatePhase] : { stage: 'installing', program: 'unknown' };
}
