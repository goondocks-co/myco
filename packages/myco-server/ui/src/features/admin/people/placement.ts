/** Who is in which project, as an admin's pages read it, and the words said about it. */
import { useQuery } from '@tanstack/react-query';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { permissionOf, useMe } from '../../../hooks/use-me';
import { fetchEveryPage, fetchJson } from '../../../lib/api';
import { live } from '../../../lib/live';
import { count, listed } from '../../today/words';
import type { MembershipRow, MembershipsAnswer, PlacementAnswer, PlacementSource } from '../wire';

/** What placing people in projects did. Asked only for an admin, the only member the server answers it to. */
export function usePlacement() {
  const admin = permissionOf(useMe().data, 'people').allowed;
  return useQuery({ queryKey: ['placement'], queryFn: ({ signal }) => fetchJson<PlacementAnswer>('/api/placement', signal), enabled: admin, ...live('still') });
}

/** Whether nobody waits to be placed, so who is in a project can be shown and added to: everyone has been, or there was never anyone to place. */
export const isPlaced = (answer: PlacementAnswer | undefined): boolean => answer?.phase === 'complete' || answer?.phase === 'fresh';
export const usePlaced = (): boolean => isPlaced(usePlacement().data);

/** One person's projects, or one project's people; nothing is asked while `of` is null. */
export function useMemberships(of: { memberId: string } | { projectId: string } | null) {
  const path = of === null ? '' : 'projectId' in of ? `/api/projects/${encodeURIComponent(of.projectId)}/members` : `/api/memberships?member=${encodeURIComponent(of.memberId)}`;
  return useQuery({ queryKey: ['memberships', path], queryFn: ({ signal }) => fetchEveryPage<MembershipsAnswer>(path, 'rows', signal), enabled: of !== null, ...live('still') });
}

/** The projects the viewer is in, whoever they are. */
export const useOwnMemberships = () =>
  useQuery({ queryKey: ['memberships', 'mine'], queryFn: ({ signal }) => fetchEveryPage<MembershipsAnswer>('/api/memberships/mine', 'rows', signal), ...live('still') });

const HOW: Readonly<Record<MembershipRow['via'], string>> = {
  create: 'Created it', invite: 'Invited', add: 'Added', request: 'Asked to join', upgrade: 'Placed by Myco from recorded work',
};

/** How and when a person came to be in a project, naming who added or invited them where the page can. */
export function addedWords(row: MembershipRow, nameOf: (id: string) => string | null, now: number): string {
  const by = row.via === 'add' || row.via === 'invite' ? nameOf(row.addedBy) : null;
  return `${HOW[row.via]} ${agoWords(row.addedAt, now)}${by === null ? '' : ` by ${by}`}`;
}

/** A project's name in a person's list, saying when it is archived. */
export const projectWords = (row: Pick<MembershipRow, 'projectName' | 'projectArchivedAt'>): string =>
  `${row.projectName ?? 'A project'}${row.projectArchivedAt === null ? '' : ' (archived)'}`;

/** A person's projects in one sentence, after `lead` and before `then`; `none` where they are in none. */
export const projectsSentence = (rows: readonly MembershipRow[], lead: string, none: string, then = ''): string =>
  rows.length === 0 ? none : `${lead} ${listed(rows.map(projectWords))}.${then === '' ? '' : ` ${then}`}`;

/** "in 3 projects", "in no project". */
export const projectsCount = (projects: number): string => projects === 0 ? 'in no project' : `in ${count(projects, 'project')}`;

/** The kinds of record a placement can leave unmatched: each kind's heading, and what one of them reads as. */
export const SOURCE_WORDS: Readonly<Record<PlacementSource, { heading: string; one: string }>> = {
  sessions: { heading: 'Sessions', one: 'A session' },
  spores: { heading: 'Spores', one: 'A spore' },
  plans: { heading: 'Plans', one: 'A plan' },
  project_remotes: { heading: 'Repository addresses', one: 'A repository' },
  machine_settings: { heading: 'Machine settings', one: 'A machine’s settings' },
  member_credentials: { heading: 'Sign-ins Myco couldn’t end', one: 'A sign-in' },
  enrollment_authorities: { heading: 'Codes Myco couldn’t end', one: 'A code' },
};
