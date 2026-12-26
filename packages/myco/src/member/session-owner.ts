/** The member a credential says it is; absent where it does not say (a sandbox's environment, a token given by hand). */
export interface Login { memberId?: string }

/**
 * Whether what names `memberId` waits for that member: it goes only with a login that says it is theirs. One that does
 * not say whose it is waits here as another person's does, and so does everything named while nobody is signed in
 * (`null`). What names nobody waits for nobody.
 */
export function waitsForAnother(memberId: string | undefined, login: Login | null): boolean {
  return memberId !== undefined && login?.memberId !== memberId;
}

/** The member id of a server's answer; undefined where it names none, so a missing one is never a name. */
export const answeredMember = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
