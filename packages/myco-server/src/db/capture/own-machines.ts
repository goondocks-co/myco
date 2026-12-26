import type { RelationalStore } from '../../core/adapters.js';
import { machineNameSql } from '../identity/machine-claim.js';
import { read, readSet } from '../index.js';

interface OwnMachineName { machine_id: string; name: string | null }

const SELECT = `SELECT mc.machine_id, ${machineNameSql('mc')} AS name FROM machine_claims mc WHERE mc.member_id = ?1`;
const all = read<[member: string], OwnMachineName>({ name: 'capture.ownMachineNames', sql: SELECT });
const named = read<[member: string, machines: string], OwnMachineName>({ name: 'capture.ownMachineNamesFor', sql:
  `${SELECT} AND mc.machine_id IN (SELECT value FROM json_each(?2))` });

/** Each claimed machine of `member` with its name; restricted to `machineIds` when given. */
export async function ownMachineLabels(db: RelationalStore, member: string, machineIds?: readonly string[]): Promise<OwnMachineName[]> {
  const [rows] = await readSet(db, machineIds === undefined ? all.bind(member) : named.bind(member, JSON.stringify(machineIds)));
  return rows;
}
