import { changing, type SchemaStep } from './schema-step.js';
import { NEXT_RETIRE_WORKER_CONTACT_PHASE } from './schema-vNEXT-retire-worker-contact-phase.js';

export const RETIRE_WORKER_CONTACT_PHASE_STEP: SchemaStep = {
  version: NEXT_RETIRE_WORKER_CONTACT_PHASE,
  statements: [
    "DELETE FROM projection_catchup WHERE projection='machine_head' AND phase='machineHeadContacts'",
  ],
  reaches: changing(['projection_catchup'], 'Remove the retired machine contact cursor from the wake and recovery queues.'),
};
