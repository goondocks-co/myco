/** The member a credential says it is. A sandbox's credential, and one minted by hand, may not say. */
export interface Login { memberId?: string }

/**
 * Whether what names `memberId` waits for that member to sign in: another member is signed in, or nobody is (`null`).
 * What names nobody waits for nobody, and a login that does not say its member sends everything.
 */
export function waitsForAnother(memberId: string | undefined, login: Login | null): boolean {
  if (memberId === undefined) return false;
  return login === null || (login.memberId !== undefined && login.memberId !== memberId);
}
