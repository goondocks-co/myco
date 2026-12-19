import type { ErrorClassifier, RelationalStore } from '../core/adapters.js';
import type { AuthorizationSubject } from './authorization.js';
import { dashboardPermissions } from './dashboard-permissions.js';
import { viewerScope } from '../core/viewer-scope.js';
import { admittedProjectsText } from '../db/meta/marks.js';
import { accountMembership, hasLinkedAdmin, previewIdentityLinkAuthority, spendIdentityLinkAuthority } from './identity-link.js';
import { tryNameMemberFromLogin } from './members-admin.js';

/** The GitHub account a verified session names, which need not be a member. Every write names the account or the one-use key it presents. */
export interface SignedInAccount {
  db: RelationalStore;
  classifyError: ErrorClassifier;
  now: number;
  account: Readonly<{ sub: string; login: string }>;
  subject: Readonly<AuthorizationSubject>;
}

/** Names an unnamed member after the account it is linked to. */
async function named<M extends { id: string; label: string | null }>({ db, classifyError, account: { sub, login } }: SignedInAccount, member: M): Promise<M> {
  const label = await tryNameMemberFromLogin(db, member.id, sub, login, classifyError);
  return label === null ? member : { ...member, label };
}

/** What a signed-in account may do for itself, ahead of any membership. */
export const accountOperations = {
  /** The account, and the member it is linked to or null: the one read that tells "signed in" from "a member". */
  async me(actor: SignedInAccount) {
    const { db, account: { sub, login }, subject } = actor;
    const member = subject.memberId === undefined ? null
      : await named(actor, { id: subject.memberId, label: subject.label ?? null, role: subject.role === 'member' ? 'member' as const : 'admin' as const });
    return {
      sub, login, member,
      viewerScope: member && await viewerScope(subject.role, await admittedProjectsText(db, member.role === 'admin' ? { kind: 'unrestricted' } : { kind: 'mine', memberId: member.id })),
      membership: await accountMembership(db, sub), owner: subject.role === 'owner', permissions: dashboardPermissions(subject),
    };
  },
  /** Without `confirm`, the member a live key names. With it, the spend that binds this account to that member. */
  async link(actor: SignedInAccount, { key, confirm }: { key: string; confirm: boolean }) {
    const { db, now, account } = actor;
    const result = confirm ? await spendIdentityLinkAuthority(db, key, account.sub, now) : await previewIdentityLinkAuthority(db, key, now);
    if (!result.ok) return { refused: result.reason, ownerless: result.reason === 'denied' && !await hasLinkedAdmin(db) };
    return confirm ? { linked: await named(actor, result.member) } : { preview: result.member };
  },
  /** The session is the browser's cookie alone, so ending it stores nothing. */
  signOut: async (_actor: SignedInAccount) => null,
};
