import type { RelationalStore } from '../core/adapters.js';
import { machineBlockFor } from '../core/machine-settings.js';
import { parseMachineSettingsRevision, type MachineUpdateReport } from '@goondocks/myco-shared/member-protocol';
import type { AdmittedProjects } from '../read/scope.js';
import type { MemberAuth } from './tokens.js';

/** What a machine says of the settings it holds: the revision and order it confirms, and what its updates did. */
export interface MachineReport {
  machineSettingsFeature?: boolean;
  machineSettingsRevision?: string;
  machineSettingsOrder?: number;
  machineSettingsInvalidated?: boolean;
  machineUpdateReport?: MachineUpdateReport;
}

/**
 * One machine's settings exchange, bound to the credential it presents and the Projects that credential reaches. The
 * caller words the answer and cannot name another machine or member; a machine the member does not claim is answered nothing.
 */
export function machineExchange(db: RelationalStore, machine: { memberId: string; machineId: string; tokenId: string; admitted: AdmittedProjects }, report: MachineReport, clock: () => number) {
  const ask = { ...report, clock };
  return Object.freeze({
    settings: () => machineBlockFor(db, machine, ask),
    /** The settings a delivery carries back: none while the machine's report matches what the Deployment holds for it. */
    async changes(held: NonNullable<MemberAuth['machineSettings']>) {
      const needed = !held.supported || parseMachineSettingsRevision(report.machineSettingsRevision)?.counter !== held.revision
        || (report.machineSettingsOrder ?? -1) > held.order || (report.machineUpdateReport?.order ?? -1) > held.updateOrder || held.pending;
      return needed ? machineBlockFor(db, machine, { ...ask, answer: 'changes' }) : null;
    },
  });
}
export type MachineExchange = ReturnType<typeof machineExchange>;
