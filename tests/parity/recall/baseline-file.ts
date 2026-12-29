/**
 * The recall gold set baseline (#1154): what each front door served for every case, which the parity eval holds each
 * release to. Recorded, never edited: `MYCO_EVAL_RECORD=1 npm run test:parity` writes it.
 */
import { existsSync, readFileSync, writeFileSync } from "../../support/fenced-fs.mjs";
import path from 'node:path';
import type { RecallBaseline } from './score.ts';

export const RECALL_BASELINE_FILE = path.join(import.meta.dir, 'recall-baseline.json');

export const readRecallBaseline = (file = RECALL_BASELINE_FILE): RecallBaseline | null =>
  existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as RecallBaseline : null;

export function writeRecallBaseline(baseline: RecallBaseline, file = RECALL_BASELINE_FILE): void {
  writeFileSync(file, `${JSON.stringify(baseline, null, 1)}\n`);
}
