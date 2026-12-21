const removalReasons = new Map([
  ['cursor', 'Cursor was removed from runners because its terminal program was replaced.'],
  ['grok-build', 'Grok Build was removed from runners because Myco cannot restrict all of its tools to the run’s permissions.'],
]);

export const retiredRunnerHarness = (id: string): boolean => removalReasons.has(id);

export function retiredRunnerHarnessNotices(offers: readonly { id: string }[]): string[] {
  return [...new Set(offers.flatMap(({ id }) => {
    const reason = removalReasons.get(id);
    return reason === undefined ? [] : [reason];
  }))];
}
