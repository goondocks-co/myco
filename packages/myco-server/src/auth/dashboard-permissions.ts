import { projectsAction, type AuthorizationSubject, type AuthorizationResource } from './authorization.js';
import { dashboardPolicies } from './http-authorization.js';

/** Project possible actions without granting access to any individual resource. */
export function dashboardPermissions(subject: AuthorizationSubject) {
  const can = (key: keyof typeof dashboardPolicies, evidence: Partial<AuthorizationResource> = {}) =>
    projectsAction(subject, dashboardPolicies[key], evidence);
  const permission = (allowed: boolean, reason: string) => ({ allowed, reason: allowed ? null : reason });
  const scoped = (all: boolean, own: boolean, reason: string) => ({ scope: all ? 'all' as const : own ? 'own' as const : 'none' as const, reason: all ? null : reason });
  return {
    runners: permission(can('runners'), 'An owner or administrator can manage machines running Myco’s work.'),
    settings: permission(can('settings'), 'An administrator can change server settings.'),
    keys: permission(can('keys'), 'An administrator can manage keys.'),
    people: permission(can('people'), 'An administrator can invite and manage members. Only the owner can manage another administrator.'),
    roles: permission(can('roles'), 'Only the owner can change administrator access or transfer ownership.'),
    projects: permission(can('projects'), 'An administrator can manage Projects.'),
    backups: permission(can('backups'), 'An administrator can manage backups. Backups include raw uploads.'),
    machines: scoped(can('machines'), can('machines', { ownerMemberId: subject.memberId }), 'You can manage only your own machines.'),
    machineSettings: scoped(can('machineSettings'), can('machineSettings', { claimantMemberId: subject.memberId }), 'Only the member this machine belongs to can change which folders are recorded or connect repositories.'),
    runsCancel: scoped(can('runsCancel'), can('runsCancel', { requestedBy: subject.memberId }), 'You can cancel only runs you requested.'),
    raw: { scope: can('raw', { uploader: true }) ? 'own' as const : 'none' as const, reason: 'Raw uploads are private to the member who uploaded them, including for owners and administrators.' },
  };
}
