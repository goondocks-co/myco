import { retiring, type SchemaStep } from './schema-step.js';
import { NEXT_RETIRE_TELEMETRY_REPORTS } from './schema-vNEXT-retire-telemetry-reports.js';

const reason = 'Session families read only stored session start facts, so telemetry lineage reports are unread.';
const retires = [
  ...retiring('trigger', ['telemetry_report_added', 'telemetry_report_removed', 'telemetry_report_changed'], reason),
  ...retiring('index', ['idx_telemetry_report_parent', 'idx_telemetry_report_key'], reason),
  ...retiring('table', ['telemetry_lineage_reports'], reason),
];

export const RETIRE_TELEMETRY_REPORTS_STEP: SchemaStep = {
  version: NEXT_RETIRE_TELEMETRY_REPORTS,
  statements: retires.map(({ kind, name }) => `DROP ${kind.toUpperCase()} IF EXISTS ${name}`),
  retires,
};
