import { IMPORTED_AGENT_SOURCE, MYCO_AGENT_IDS } from '../constants.js';
import { NEXT_MEMBERSHIP_MARKS } from '../db/schema-vNEXT-membership-marks.js';

type Row = Record<string, unknown>;

/** An artifact from before imported agents had a source of their own lands them by the rule that schema step applied to the stored ones. */
export function judgeImportedAgents(byTable: ReadonlyMap<string, Row[]>, schemaVersion: number): void {
  if (schemaVersion >= NEXT_MEMBERSHIP_MARKS) return;
  const ran = new Set((byTable.get('agent_runs') ?? []).map(row => row.agent_id));
  for (const row of byTable.get('agents') ?? []) {
    if (row.source === 'built-in' && (row.provider ?? row.model) == null && !MYCO_AGENT_IDS.includes(String(row.id)) && !ran.has(row.id)) row.source = IMPORTED_AGENT_SOURCE;
  }
}
