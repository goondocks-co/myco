import { withRunnerUpdateState } from '@myco/runner/update.js';

/** The new runner's part of a trial that goes well: its server answered it, and it finished a job. */
export const passTrial = (home: string): void => withRunnerUpdateState(home, state => {
  if (state.transaction !== undefined) Object.assign(state.transaction, { phase: 'probation', contactAt: 1, completedClaimAt: 1 });
});
