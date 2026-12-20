/**
 * The agents Myco offers: those whose manifest does not say `runner.offered: false`.
 *
 * Every table a choice is made from (a runner's detection and offer, the settings, the stored-key slots and the pages
 * that list them) is built from these. An agent left out still has its name, its stop reasons and its step words, which
 * describe a run and choose nothing.
 */
import { RUNNER_HARNESSES } from './runner-harnesses.generated.js';

export const OFFERED_HARNESSES = RUNNER_HARNESSES.filter((harness) => harness.offered);
