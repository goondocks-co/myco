import { credentialOperation } from '../auth/operation-handler.js';
import { parseProvisionedHarnessReport } from '../core/harness-health.js';
import { ok } from './scope.js';

/** A member reports only its own machine's provisioned harnesses. */
export const handleProvisionedHarnessReport = credentialOperation('reportHarnesses',
  body => parseProvisionedHarnessReport(body.form === 'object' ? body.fields : null)
    ?? ok({ persisted: false, code: 'invalid_field', reason: 'Send the agents set up on this machine, with one action for each that needs help' }),
  () => ok({ persisted: true }));
