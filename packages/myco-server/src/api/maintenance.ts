/**
 * Store maintenance, for the operator: what each check can do on this target and what it last found, and the
 * request that runs one now. Both read and run through `core/store-maintenance.ts`, the one path the clock's
 * jobs take as well.
 */
import { administerServer } from '../auth/operation-handler.js';
import { isMaintenanceCheck } from '../core/store-maintenance.js';
import { notFound, ok } from './scope.js';

/** `GET /api/maintenance`: every check's support on this target, its cadence, and its latest recorded outcome. */
export const handleMaintenanceStatus = administerServer('maintenance', () => undefined, checks => ok({ checks }));

/**
 * `POST /api/maintenance/{check}/run`: runs the check now, outside its cadence, and answers the recorded outcome, or
 * the running claim where the run continues past the request.
 * A refusal — unsupported here, or a run already in progress — answers 409 with its name and reason.
 */
export const handleRunMaintenance = administerServer('runMaintenance',
  ({ params: { check = '' } }) => isMaintenanceCheck(check) ? check : notFound(),
  answer => answer.outcome === 'refused'
    ? Response.json({ error: 'refused', refusal: answer.refusal, reason: answer.reason }, { status: 409 }) : ok(answer.record));
