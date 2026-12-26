import type { RelationalStore } from '../../core/adapters.js';
import { machineNameSql } from '../identity/machine-claim.js';
import { read, readSet } from '../index.js';

/** A machine capture recency will show: the member it belongs to, and what it is called. */
interface ShownMachineOwner {
  machine_id: string;
  member_id: string;
  name: string | null;
  member_label: string | null;
}

/**
 * The member and name of each machine. `machines` is a JSON array of machine ids. Each id is a primary-key lookup; only a
 * claim with no label seeks that machine's credentials, in issue order, and stops at the first label.
 */
const shown = read<[machines: string], ShownMachineOwner>({ name: 'capture.shownMachineOwners', sql:
  `SELECT mc.machine_id, mc.member_id, ${machineNameSql('mc')} AS name, m.label AS member_label
    FROM json_each(?1) asked
    CROSS JOIN machine_claims mc ON mc.machine_id = asked.value
    CROSS JOIN members m ON m.id = mc.member_id` });

/** The owners of the machines a capture-recency answer names. An empty list reads nothing. */
export async function shownMachineOwners(db: RelationalStore, machineIds: readonly string[]): Promise<ShownMachineOwner[]> {
  if (machineIds.length === 0) return [];
  const [rows] = await readSet(db, shown.bind(JSON.stringify(machineIds)));
  return rows;
}
