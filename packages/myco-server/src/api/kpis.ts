/**
 * The measures surface: what this Deployment can say about itself, measured.
 *
 * A ready answer always carries every measure, including those with an empty
 * sample. A building answer carries observation metadata and catch-up progress.
 */
import { deploymentSummary } from '../auth/operation-handler.js';
import { kpiWindow } from '../db/insights/kpis.js';
import { badRequest } from './scope.js';

export const handleKpis = deploymentSummary('kpis', ({ searchParams }) => {
  const window = kpiWindow(searchParams.get('window'));
  return window === undefined ? badRequest('window must be one of all, 7, 30, 90') : { window };
});
