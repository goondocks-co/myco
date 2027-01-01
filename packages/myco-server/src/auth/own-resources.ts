import { AUTO_JOIN_ROOTS_LEAF } from '@goondocks/myco-shared/member-protocol';
import { sha256Hex } from '../hash.js';
import { operatorSetup } from '../db/server-updates/requests.js';
import { writerFor } from '../core/settings-writer.js';
import { memberUpdateHint } from '../core/server-updates.js';
import type { CredentialPurpose } from '@goondocks/myco-shared/vocabulary';
import type { ServerEnv } from '../core/adapters.js';
import { deploymentSettings } from '../core/deployment-settings.js';
import { startedMembersOf } from '../core/plugins.js';
import { recordProvisionedHarnessReport } from '../core/harness-health.js';
import { readClaimedMachineSettings, resetMachineLeaf, setMachineLeaf } from '../core/machine-settings.js';
import { repositoryReports, uncapturedRepositories } from '../core/repository-placement.js';
import { readOwnSignals } from '../core/signals/answer.js';
import { decide, readDecisions, undo } from '../core/signals/decisions.js';
import { credentialActivity, listCredentials } from '../read/credentials.js';
import { listMachines, machineActivity, machineSummary, type MachineRow, type MachineScope } from '../read/machines.js';
import type { AdmittedProjects } from '../read/scope.js';
import { classify, emit, type Refusal } from '../telemetry.js';
import { renameMachine } from './enrollment.js';
import type { MachineExchange } from './machine-exchange.js';
import { refreshMemberToken, revokeCredentialAsMember, revokeMachineCredentialsAsMember, revokeMemberLineage, type MemberAuth, type RefreshResult } from './tokens.js';

/** The member a dashboard request acts as, and the one credential or machine the decision admitted to them. */
export interface OwnActor {
  env: ServerEnv;
  memberId: string;
  now: number;
  /** The Projects a fact told beside the member's own records may name. */
  admitted: AdmittedProjects;
  /** The admitted credential or machine. It throws on a list, which admits none. */
  target: () => string;
  /** The machines and credentials a list may hold for this member. */
  machines: MachineScope;
  credentials: () => { memberId?: string; excludedMemberId?: string };
  /** The dashboard's address, for what a decision starts. */
  origin: string;
  /** Whether this member may stop the credentials of a machine `claimant` holds. */
  canStop: (claimant: string) => boolean;
}

interface PageAsk { limit?: number; cursor?: string }
export interface CredentialAsk extends PageAsk { purpose?: CredentialPurpose }
export type StoppableMachine = MachineRow & { canStop: boolean };
const withStop = ({ canStop }: OwnActor, machine: MachineRow): StoppableMachine => ({ ...machine, canStop: canStop(machine.member.id) });

/** What a member does with their own credentials and machines, and an administrator with everyone's the policy lets them reach. */
export const ownResources = {
  credentials: ({ env, now, credentials }: OwnActor, ask: CredentialAsk) => listCredentials(env.db, now, { ...ask, ...credentials() }),
  credentialActivity: ({ env, target, admitted }: OwnActor, ask: PageAsk) => credentialActivity(env.db, target(), admitted, ask),
  revokeCredential: ({ env, memberId, target, now }: OwnActor) => revokeCredentialAsMember(env.db, memberId, target(), now),
  async machines(actor: OwnActor, ask: PageAsk) {
    const result = await listMachines(actor.env.db, actor.now, actor.machines, actor.admitted, ask);
    return { ...result, machines: result.machines.map(machine => withStop(actor, machine)) };
  },
  /** A machine outside the member's scope answers as an unknown one does. */
  async machine(actor: OwnActor, { machineId }: { machineId: string }) {
    const found = await machineSummary(actor.env.db, actor.now, actor.machines, actor.admitted, machineId);
    return found === null ? null : { ...found, machine: withStop(actor, found.machine) };
  },
  /** The repositories the member's own machines could not capture: an administrator's are theirs alone too, as only a machine's member can act on one. */
  uncaptured: ({ env, memberId, now, admitted }: OwnActor, ask: { cursor?: string; standing?: string }) => uncapturedRepositories({ db: env.db, memberId, now, admitted }, ask),
  /** What is not as it should be on the member's own machines, what they decided about it, and deciding it: an administrator's are theirs alone here too. */
  signals: ({ env, memberId, now }: OwnActor) => readOwnSignals(env, memberId, now),
  signalDecisions: ({ env, memberId, now, target }: OwnActor) => readDecisions(env, null, now, { memberId, machineId: target() }),
  decideSignal: ({ env, memberId, origin, now, target }: OwnActor, asked: Parameters<typeof decide>[1]) => decide({ env, scope: null, memberId, origin, now }, asked, { machineId: target() }),
  undoDecision: ({ env, memberId, origin, now, target }: OwnActor, { id }: { id: string }) => undo({ env, scope: null, memberId, origin, now }, id, { machineId: target() }),
  machineActivity: ({ env, target, machines, admitted }: OwnActor, ask: PageAsk) => machineActivity(env.db, target(), machines, admitted, ask),
  stopMachine: ({ env, memberId, target, now }: OwnActor) => revokeMachineCredentialsAsMember(env.db, memberId, target(), now),
  /** The name the machine took, or null when it is no longer this member's to name. */
  async renameMachine({ env, memberId, target }: OwnActor, { name }: { name: string }) {
    const machineId = target();
    if (!await renameMachine(env.db, { memberId }, machineId, name)) return null;
    emit({ kind: 'machine_renamed', machineId, actor: memberId });
    return { machineId, name };
  },
  /** The machine's settings, or null when its claim is no longer this member's. */
  async machineSettings({ env, memberId, target, admitted, now }: OwnActor) {
    const leaves = await readClaimedMachineSettings(env.db, { machineId: target(), memberId, admitted, now });
    return leaves && { machineId: target(), leaves };
  },
  setMachineSetting: ({ env, memberId, target, now }: OwnActor, { leaf, value, reset }: { leaf: string; value: unknown; reset: boolean }) =>
    reset ? resetMachineLeaf(env.db, target(), leaf, memberId, now) : setMachineLeaf(env.db, target(), leaf, value, memberId, now),
};

/** What authentication read of the presented credential's row, for the successor a refresh mints. */
export type PresentedCredential = Pick<MemberAuth, 'expiresAt' | 'lineageRoot' | 'lineageStartedAt' | 'runtime'>;

/** The member and machine behind the credential a request presents, and that machine's own settings exchange. */
export interface CredentialActor {
  env: ServerEnv;
  memberId: string;
  tokenId: string;
  machineId: string;
  /** Whether the member administers the server and the credential is bound to no Project. */
  admin: boolean;
  presented: PresentedCredential;
  exchange: MachineExchange;
  now: number;
}

/** What a machine does over its own credential. Each names the credential or machine the decision admitted and no other. */
export const credentialOperations = {
  /** One refusal event carries the classifier only, whether the body or the lineage was refused. */
  async refresh({ env, memberId, tokenId, machineId, presented, now }: CredentialActor, { malformed }: { malformed: Refusal | null }): Promise<RefreshResult> {
    const result: RefreshResult = malformed === null ? await refreshMemberToken(env.db, { ...presented, memberId, tokenId, machineId }, now)
      : { refreshed: false, code: malformed.classifier, reason: malformed.reason };
    if (!result.refreshed) emit({ kind: 'refresh_refused', memberId, tokenId, reason: result.code });
    return result;
  },
  /** Ends every live token in the presented credential's lineage. */
  async revoke({ env, memberId, tokenId, now }: CredentialActor) {
    const { revoked } = await revokeMemberLineage(env.db, tokenId, now, memberId);
    emit({ kind: 'credential_revoked', tokenId, revokedBy: memberId, revoked: revoked > 0, rows: revoked });
    return revoked;
  },
  reportRepository: ({ env, memberId, machineId, now }: CredentialActor, report: Parameters<typeof repositoryReports.report>[1]) =>
    repositoryReports.report({ db: env.db, memberId, machineId, now }, report),
  settleRepository: ({ env, memberId, machineId, now }: CredentialActor, settled: Parameters<typeof repositoryReports.settle>[1]) =>
    repositoryReports.settle({ db: env.db, memberId, machineId, now }, settled),
  reportHarnesses: ({ env, machineId, now }: CredentialActor, report: Parameters<typeof recordProvisionedHarnessReport>[2]) => recordProvisionedHarnessReport(env.db, machineId, report, now),
  /**
   * Setup's answer on automatic server updates, on or declined: the operator machine that just bound itself, held by an
   * administrator, proves the bind with the proof whose digest it stored, and the setting is written at the revision that proof names.
   * The route is declared as a settings administration, so a member who is not an administrator is refused before this runs.
   */
  async enableServerUpdates({ env, exchange, admin, machineId, memberId, now }: CredentialActor, choice: { proof: string; revision: number; automatic: boolean }) {
    const machine = await exchange.settings();
    // The bind stored the digest of what setup was answered: turning updates on, or declining them, at this revision.
    const fingerprint = await sha256Hex(JSON.stringify(choice.automatic ? [choice.proof, choice.revision] : [choice.proof, choice.revision, false]));
    if (!admin || !machine || !await operatorSetup(env.db, machineId, memberId, fingerprint)) return { refused: 'unauthorized' } as const;
    const result = await writerFor(env).setServerUpdatesAsOperator({ machineId, memberId, fingerprint }, choice.automatic, memberId, now, choice.revision);
    return result.applied ? { enabled: choice.automatic } as const : { refused: result.refusal.reason, refusal: result.refusal } as const;
  },
  /** The folders the presenting machine captures repositories under, for that machine alone. */
  setCaptureFolders: ({ env, memberId, machineId, now }: CredentialActor, folders: unknown) => setMachineLeaf(env.db, machineId, AUTO_JOIN_ROOTS_LEAF, folders, memberId, now),
  /**
   * The machine's own settings, where its member claims it, what of a session's start the plugins ask it for, and to an administrator the Deployment's, redacted. The
   * machine's are read first and apart: a Deployment leaf that cannot be described never keeps a machine from its own.
   */
  async settings({ env, exchange, admin, machineId, memberId, now }: CredentialActor) {
    const machine = await exchange.settings();
    const hint = machine === null ? {} : await memberUpdateHint(env.db, { machineId, memberId }, now);
    const startedWith = await startedMembersOf(env.db);
    if (!admin) return { machine, startedWith, deployment: undefined, ...hint };
    const deployment = await deploymentSettings(env, true).catch((error: unknown) => {
      emit({ kind: 'member_settings_unreadable', error_class: classify(error) });
      return { leaves: [], taskTiers: [], embedding: null, quickJobs: null, unreadable: true };
    });
    return { machine, startedWith, deployment, ...hint };
  },
};
