import { changing, reaching, retiring, type SchemaStep } from './schema-step.js';
import { telemetrySpanAdded } from './schema-steps-telemetry.js';
import { NEXT_TELEMETRY_INTAKE } from './schema-vNEXT-telemetry-intake.js';

export const TELEMETRY_INTAKE_STEP: SchemaStep = {
  version: NEXT_TELEMETRY_INTAKE,
  statements: [
    'ALTER TABLE telemetry_totals ADD COLUMN intake_pending INTEGER NOT NULL DEFAULT 0',
    'DROP TRIGGER IF EXISTS telemetry_span_added',
    telemetrySpanAdded('wake_revision=wake_revision+(intake_pending=0),intake_pending=1'),
    `CREATE INDEX IF NOT EXISTS idx_telemetry_invocation_key_window
      ON telemetry_resolutions(project_id,session_id,key_id,started_at,trace_id,span_id) WHERE invocation=1`,
  ],
  retires: retiring('trigger', ['telemetry_span_added'], 'Only the first fresh span between work passes requests a wake.'),
  reaches: [
    ...changing(['telemetry_totals'], 'Track pending intake independently of due background work.'),
    ...reaching(['telemetry_spans'], 'Publish the intake wake with the span.'),
    ...reaching(['telemetry_resolutions'], 'Seek each eligible sender’s invocation page in cursor order.'),
  ],
};
