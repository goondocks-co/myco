import { SHARING_TERMS_LEAF, type SharingAnswer } from '@goondocks/myco-shared/sharing';
import type { MemberRole } from '../../auth/roles.js';
import { assertion, read, refusalCode, type Bound } from '../index.js';
import { storedLeafSql } from '../settings/admission.js';

/** A Project an invitation names, as it is called now. */
export interface InvitedProject { projectId: string; name: string }

/** The active Projects the invitation `alias` names, by name, as JSON: one archived or removed since is left out. */
export const invitedProjectsSql = (alias: string): string => `(SELECT json_group_array(json_object('projectId',named.project_id,'name',named.name)) FROM (
    SELECT p.project_id,p.name FROM json_each(COALESCE(${alias}.invited_projects,'[]')) j JOIN projects p ON p.project_id=j.value
    WHERE p.archived_at IS NULL ORDER BY p.name,p.project_id) named)`;
const TERMS = storedLeafSql(`'${SHARING_TERMS_LEAF}'`);

export interface OfferRow { created_by_member: string | null; projects: string; terms: string | null }
/** What an invitation offers now: its active Projects, and this server's terms as they are stored. */
export const offerRead = read<[keyHash: string], OfferRow>({
  name: 'enrollment.offer',
  sql: `SELECT a.created_by_member,${invitedProjectsSql('a')} AS projects,${TERMS} AS terms FROM enrollment_authorities a WHERE a.key_hash=?1`,
});

/** What a new person is shown before they join, and what joining with it does. */
export interface Offer {
  /** What the store answered, which the joining commit holds unchanged. */
  row: OfferRow;
  projects: readonly InvitedProject[];
  /** What is kept with the person who accepts it. */
  shown: SharingAnswer & { role: MemberRole; projects: readonly string[] };
  /** Stands for exactly `shown` and the Projects behind its names, on this one invitation: two Projects may share a name. */
  accept: string;
}

export const OFFER_CHANGED = refusalCode('enrollment_offer_changed');
const stands = assertion<[keyHash: string, projects: string, terms: string | null]>({
  name: 'enrollment.offerStands', refusal: OFFER_CHANGED,
  when: `EXISTS (SELECT 1 FROM enrollment_authorities a WHERE a.key_hash=?1 AND ${invitedProjectsSql('a')}=?2 AND ${TERMS} IS ?3)`,
});
/** What was read of the invitation is still what it offers. */
export const offerStands = (keyHash: string, { projects, terms }: OfferRow): Bound => stands.bind(keyHash, projects, terms);

/** Those of the given Projects that take nobody new: archived, removed or never there. */
export const inactiveAmong = read<[projects: string], { projectId: string }>({
  name: 'enrollment.inactiveProjects',
  sql: 'SELECT j.value AS projectId FROM json_each(?1) j WHERE NOT EXISTS (SELECT 1 FROM projects p WHERE p.project_id=j.value AND p.archived_at IS NULL)',
});
