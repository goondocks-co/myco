import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_STEPS } from '@myco-server-worker/db/schema.js';

/**
 * Databases one test process built, kept in the run's temp root for the processes that follow.
 *
 * Replaying every schema step takes seconds and most test files run in a process of their own, so the first process of
 * a run to need a database builds it and the others copy it. The name is drawn from the schema's steps: a changed
 * schema is another image. The root goes when the run ends.
 */
const SCHEMA_KEY = createHash('sha256').update(JSON.stringify(SCHEMA_STEPS.map((step) => [step.version, step.statements]))).digest('hex').slice(0, 16);

const runImagePath = (kind: string): string | null =>
  process.env.MYCO_TEST_RUN_ROOT ? path.join(process.env.MYCO_TEST_RUN_ROOT, `myco-schema-${kind}-${SCHEMA_KEY}.sqlite`) : null;

/** The image an earlier process of this run left, or null. */
export function runImage(kind: string): Uint8Array | null {
  const file = runImagePath(kind);
  try { return file === null ? null : fs.readFileSync(file); } catch { return null; }
}

/** Leaves a built image for the later processes of this run, whole or not at all. */
export function keepRunImage(kind: string, image: Uint8Array): Uint8Array {
  const file = runImagePath(kind);
  if (file === null) return image;
  const partial = `${file}.${process.pid}.partial`;
  try { fs.writeFileSync(partial, image); fs.renameSync(partial, file); } catch { fs.rmSync(partial, { force: true }); }
  return image;
}
