import type { RunPort } from '../../core/run-tools.js';
import type { ToolInput } from '../validate.js';

/** `myco_run_curation`: a curation run's one checked answer for the group it was offered. */
export async function handleRunCuration(input: ToolInput, group: RunPort<'answerCuration'>): Promise<unknown> {
  return group.submit(input);
}
