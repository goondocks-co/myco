import type { RelationalStore } from '../core/adapters.js';
import { guardedStore, boundWriteGuardStore } from '../db/kernel/guarded-store.js';
import { credentialRefusal } from './write-authority-store.js';
import type { TokenRevokedError } from '../telemetry.js';
import { MEMBER_WRITE_REFUSED, PROJECT_WRITE_REFUSED, RESOURCE_WRITE_REFUSED, memberWriteAuthority, type memberEvidence } from '../db/auth/write-authority.js';
import { refusalDetail, refused } from '../db/index.js';
import { MemberWriteRefused, ResourceWriteRefused } from './member-write-refusal.js';
export { MemberWriteRefused, ResourceWriteRefused } from './member-write-refusal.js';

export interface MemberWriteActor { memberId: string; authority: 'admin' | 'member' }

/** The request's mutations retain its admitted authority at each atomic write. */
export function memberWriteStore(db: RelationalStore, memberId: string, authority: 'admin' | 'member', onRefused: () => void = () => {}): RelationalStore {
  return boundWriteGuardStore(db, () => memberWriteAuthority.bind(memberId, authority === 'admin' ? null : memberId), error => {
    if (refused(error, MEMBER_WRITE_REFUSED)) { onRefused(); throw new MemberWriteRefused(); }
    throw error;
  });
}

/** `stillVisible` says whether the caller could still see every Project the request named as the store refused. */
export class ProjectWriteRefused extends Error {
  constructor(readonly stillVisible: boolean) { super('Project not found'); }
}
export type DecisionRefusal = ProjectWriteRefused | ResourceWriteRefused | MemberWriteRefused | TokenRevokedError;

export function decisionWriteStore(db: RelationalStore, evidence: ReturnType<typeof memberEvidence>,
  onRefused: (error: DecisionRefusal) => void, clock: () => number): RelationalStore {
  return guardedStore(db, {
    before: () => evidence.before(clock),
    refusal(error) {
      const member = refusalDetail(error, MEMBER_WRITE_REFUSED), project = refusalDetail(error, PROJECT_WRITE_REFUSED);
      const denial = project !== null ? new ProjectWriteRefused(project === '1')
        : refused(error, RESOURCE_WRITE_REFUSED) ? new ResourceWriteRefused('Resource changed')
        : member !== null ? new MemberWriteRefused(member === '1')
        : evidence.id ? credentialRefusal(error, evidence.id) : null;
      if (!denial) throw error;
      onRefused(denial);
      throw denial;
    },
  });
}
