import { SHARING_TEXT, type InvitationOffer, type InvitationRefused } from '@goondocks/myco-shared/sharing';
import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import type { RelationalStore } from '../core/adapters.js';
import { sharingTermsOf } from '../core/sharing.js';
import { first } from '../db/index.js';
import { offerRead, type InvitedProject, type Offer } from '../db/identity/invitation-offer.js';
import { sha256Hex } from '../hash.js';
import type { MemberRole } from './roles.js';
import { enrollmentRefused, enrollmentTarget, explainEnrollment, presentedKey } from './enrollment.js';

/** How much of the digest stands for what was shown: a person may type it. */
const ACCEPT_CHARS = 16;

/** What the invitation with this digest offers a new person at `role`, or null where there is none. */
export async function invitationOffer(db: RelationalStore, keyHash: string, role: MemberRole): Promise<Offer | null> {
  const row = await first(db, offerRead.bind(keyHash));
  if (row === null) return null;
  const projects = JSON.parse(row.projects) as InvitedProject[];
  const shown = { role, text: SHARING_TEXT, terms: sharingTermsOf(row.terms), projects: projects.map(project => project.name) };
  return { row, projects, shown, accept: (await sha256Hex(JSON.stringify([keyHash, shown.role, shown.text, shown.terms, shown.projects]))).slice(0, ACCEPT_CHARS) };
}

/** Reads an invitation for whoever holds its key, and spends nothing. A key that opens nothing is told why, as joining would say it, and no more. */
export async function readInvitation({ db, now }: { db: RelationalStore; now: number }, { key }: { key: string }): Promise<InvitationOffer | InvitationRefused> {
  const presented = presentedKey(key);
  if ('refused' in presented) return { open: false, ...presented.refused };
  const explained = await explainEnrollment(db, key, now);
  if (!explained.admissible) return { open: false, ...enrollmentRefused(explained.reason) };
  const keyHash = await sha256Hex(MYCO_TOKENS[presented.kind].digestInput(key));
  const target = await enrollmentTarget(db, keyHash, presented.kind);
  if (target !== null && target.memberId !== null) return { open: true, for: 'machine' };
  const offer = target === null ? null : await invitationOffer(db, keyHash, target.role);
  return target === null || offer === null ? { open: false, ...enrollmentRefused('unknown') }
    : { open: true, for: 'person', ...offer.shown, accept: offer.accept };
}
