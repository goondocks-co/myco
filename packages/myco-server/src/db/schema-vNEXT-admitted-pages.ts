import { NEXT_DELEGATION_LABEL } from './schema-vNEXT-delegation-label.js';

/** Placeholders; the coordinator assigns the real numbers at merge. One step per table, so each applies on its own. */
export const NEXT_ADMITTED_PAGES = NEXT_DELEGATION_LABEL + 1;
export const NEXT_ADMITTED_FINISHED_RUNS = NEXT_ADMITTED_PAGES + 1;
export const LAST_ADMITTED_PAGES = NEXT_ADMITTED_FINISHED_RUNS + 1;
