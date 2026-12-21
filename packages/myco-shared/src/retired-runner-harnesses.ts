const RETIREMENTS = {
  cursor: { name: 'Cursor', reason: 'its terminal program was replaced' },
  'grok-build': { name: 'Grok Build', reason: 'Myco cannot restrict all of its tools to the run’s permissions' },
} as const;

type RetiredRunnerHarness = keyof typeof RETIREMENTS;
export const RETIRED_RUNNER_HOLD_PREFIX = 'retired_runner:';
export type RetiredRunnerHold = `${typeof RETIRED_RUNNER_HOLD_PREFIX}${RetiredRunnerHarness}`;

export function retiredRunnerHarness(id: unknown): id is RetiredRunnerHarness {
  return typeof id === 'string' && Object.hasOwn(RETIREMENTS, id);
}

export const retiredRunnerHold = (id: unknown): RetiredRunnerHold | null =>
  retiredRunnerHarness(id) ? `${RETIRED_RUNNER_HOLD_PREFIX}${id}` : null;

export const RETIRED_RUNNER_HOLD_WORDS = Object.fromEntries(Object.entries(RETIREMENTS).map(([id, { name }]) =>
  [`${RETIRED_RUNNER_HOLD_PREFIX}${id}`, `${name} is no longer a runner: choose another agent.`])) as Readonly<Record<RetiredRunnerHold, string>>;

export const retiredRunnerHoldWords = (id: unknown): string | null => {
  const hold = retiredRunnerHold(id);
  return hold === null ? null : RETIRED_RUNNER_HOLD_WORDS[hold];
};

export const isRetiredRunnerHold = (hold: string | null): hold is RetiredRunnerHold =>
  hold !== null && Object.hasOwn(RETIRED_RUNNER_HOLD_WORDS, hold);

export function retiredRunnerHarnessNotice(id: string): string | null {
  if (!retiredRunnerHarness(id)) return null;
  const { name, reason } = RETIREMENTS[id];
  return `${name} was removed from runners because ${reason}.`;
}

export function retiredRunnerHarnessNotices(offers: readonly { id: string }[]): string[] {
  return [...new Set(offers.flatMap(({ id }) => retiredRunnerHarnessNotice(id) ?? []))];
}
