import { identityLinkRefusal, PLACEMENT_CHANGED, PLACEMENT_UNFINISHED, PROJECT_EXIT_REFUSALS, PROJECT_MEMBER_GONE, PROJECT_MEMBER_REFUSALS, projectExitRefusal, projectMemberRefusal, revokeMemberRefusal } from '@goondocks/myco-shared/vocabulary';
import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { ApiError, deleteJson, fetchEveryPage, refusedWords, patchJson, postJson, putJson } from '../lib/api';
import type { InvitationsAnswer, MemberRow, MembershipRow, MembersAnswer, MintedInvitation, PersonRow, PlacementAnswer } from '../features/admin/wire';
import { useIdentityMutation, useIsAdmin } from './use-me';
import { MACHINE_LIST_KEY } from '../features/admin/machines';
import { live } from '../lib/live';
import { thenRead } from '../lib/query-client';
export { usePaged } from './use-paged';

export type { ActivityRow, CredentialRow, InvitationRow, MemberRow } from '../features/admin/wire';

function readMembers<Row extends PersonRow>(enabled: boolean) {
  return queryOptions({ queryKey: ['members'], queryFn: ({ signal }) => fetchEveryPage<MembersAnswer<Row>>('/api/members', 'members', signal), enabled, ...live('still') });
}

/** The people on the server, as any member may name them. An administrator's answer also holds those removed. */
export function useMembers() {
  return useQuery(readMembers<PersonRow>(true));
}

/** The same list as an administrator manages it: roles, sign-ins and machines. Read only where `useIsAdmin` says so. */
export function useManagedMembers() {
  return useQuery(readMembers<MemberRow>(useIsAdmin()));
}

/**
 * Open invitations; asked only where `enabled`, which a page sets for an admin, the only member the server answers them
 * to. While one is open it may be used at any moment, elsewhere, so it is read again until none is; one that is gone
 * brought a person or a machine, or lapsed, so those lists are read again with it.
 */
export function useInvitations(options: { enabled?: boolean } = {}) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['invitations'], queryFn: ({ signal }) => fetchEveryPage<InvitationsAnswer>('/api/enrollment', 'invitations', signal), enabled: options.enabled ?? true,
    ...live<InvitationsAnswer>({ whileMoving: (answer) => (answer?.invitations.length ?? 0) > 0 }),
  });
  const seen = useRef<ReadonlySet<string>>(new Set());
  const invitations = query.data?.invitations;
  useEffect(() => {
    if (invitations === undefined) return;
    const open = new Set(invitations.map((invitation) => invitation.id));
    const gone = [...seen.current].some((id) => !open.has(id));
    seen.current = open;
    if (gone) for (const queryKey of [['members'], MACHINE_LIST_KEY]) void client.invalidateQueries({ queryKey });
  }, [client, invitations]);
  return query;
}

type AccessRefusal = typeof revokeMemberRefusal.values[number] | typeof identityLinkRefusal.values[number]
  | 'member_is_runtime' | 'bad_request' | 'already_archived' | 'not_archived' | 'placement_changed' | 'placement_unfinished';

const REFUSALS: Record<AccessRefusal, string | null> = {
  absent: null, active_owner: null, not_owner: null, system_member: null,
  denied: null, identity_taken: null, account_removed: null, link_requires_admin: null,
  [revokeMemberRefusal.key.last_member]: 'This is the last member with a connected account; the server would be left with nobody who can sign in.',
  [revokeMemberRefusal.key.last_admin]: 'This is the only admin who can sign in; add or link another admin first.',
  [revokeMemberRefusal.key.already_revoked]: 'Already removed.',
  [revokeMemberRefusal.key.revision_conflict]: 'Something changed while this was open. Try again.',
  [identityLinkRefusal.key.member_revoked]: 'That member has been removed.',
  [identityLinkRefusal.key.member_linked]: 'That member already has a GitHub account connected. Changing it needs the server operator.',
  member_is_runtime: 'That is Myco’s own account; nobody signs in as it.',
  bad_request: null,
  already_archived: 'Already archived.',
  not_archived: 'Not archived.',
  placement_changed: PLACEMENT_CHANGED,
  placement_unfinished: PLACEMENT_UNFINISHED,
};

/** What to tell the person when the server refused, in their words. */
export function refusalText(err: unknown): string {
  if (err instanceof ApiError) {
    const code = err.code;
    const words = code !== undefined && Object.hasOwn(REFUSALS, code) ? REFUSALS[code as AccessRefusal] : null;
    if (words !== null) return words;
    if (err.status === 404) return 'That is no longer here.';
    return refusedWords(err);
  }
  return 'Could not reach the server.';
}

/** Why a person could not be added to a project, in the words the server and the command line use too. */
export function addRefusalText(err: unknown): string {
  if (!(err instanceof ApiError)) return refusalText(err);
  if (err.status === 404) return PROJECT_MEMBER_GONE;
  return projectMemberRefusal.has(err.code) ? PROJECT_MEMBER_REFUSALS[err.code] : refusalText(err);
}

/** Why nobody was taken out of a project, in the server's words. */
export function exitRefusalText(err: unknown): string {
  return err instanceof ApiError && projectExitRefusal.has(err.code) ? PROJECT_EXIT_REFUSALS[err.code] : refusalText(err);
}

/** What to tell the person when the server accepted a stop and ended no sign-in. */
export const NO_SIGN_IN_STOPPED = 'No sign-in was stopped. It may have ended, or you may no longer be allowed to stop it.';

/** What stopping several credentials came to: those this request stopped, and each the server failed to answer with why. One in neither was not stopped. */
export interface RevokeOutcome {
  stopped: string[];
  failed: Array<{ id: string; error: unknown }>;
}

/** The reads a machine's name appears in, by the first part of their query key. */
export const MACHINE_NAME_READS = [MACHINE_LIST_KEY[0], 'status', 'today', 'sessions', 'session', 'work', 'runs', 'run'] as const;

/** One mutation per access act; each refreshes the lists it changes. One that answers a key or an outcome to read shows it at once. */
export function useAccessActions() {
  const client = useQueryClient();
  const refresh = (...keys: string[]) => Promise.all(keys.map((k) => client.invalidateQueries({ queryKey: [k] })));
  return {
    revokeMember: useIdentityMutation({ mutationFn: (id: string) => postJson<{ revoked: boolean }>(`/api/members/${encodeURIComponent(id)}/revoke`), onSuccess: () => refresh('members', 'invitations', 'credentials', 'machines') }),
    changeRole: useIdentityMutation({
      mutationFn: ({ memberId, role, expectedRevision }: { memberId: string; role: 'admin' | 'member'; expectedRevision: string }) =>
        postJson<{ memberId: string; role: 'admin' | 'member'; roleRevision: string }>(`/api/members/${encodeURIComponent(memberId)}/role`, { member_id: memberId, role, expected_revision: expectedRevision }),
      ...thenRead(() => refresh('members', 'ownership')),
    }),
    addToProject: useMutation({
      mutationFn: ({ memberId, projectId }: { memberId: string; projectId: string }) => putJson<unknown>(`/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(memberId)}`, {}),
      ...thenRead(() => refresh('members', 'memberships', 'projects', 'attention')),
    }),
    /** Ends the one membership the page read: the viewer leaves, or an administrator takes the person out. What the viewer may see is read again with it. */
    endMembership: useIdentityMutation({
      mutationFn: ({ membership: { projectId, memberId, startRevision }, own }: { membership: MembershipRow; own: boolean }) =>
        deleteJson<unknown>(`/api/projects/${encodeURIComponent(projectId)}/${own ? 'membership' : `members/${encodeURIComponent(memberId)}`}`, {}, { startRevision }),
      ...thenRead(() => refresh('members', 'memberships', 'projects', 'machines', 'credentials', 'invitations', 'attention')),
    }),
    dismissHeld: useMutation({
      mutationFn: ({ memberId, projectId }: { memberId: string; projectId: string }) =>
        postJson<{ dismissed: boolean }>(`/api/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(memberId)}/held-work/dismiss`, {}),
      ...thenRead(() => refresh('attention')),
    }),
    dismissPlacement: useMutation({ mutationFn: (generation: number) => postJson<PlacementAnswer>('/api/placement/dismiss', { generation }), ...thenRead(() => refresh('placement', 'attention')) }),
    // A minted key lives only in the page's own state: the mutation keeps no copy once it has answered.
    mintInvitation: useMutation({ gcTime: 0, mutationFn: (body: { memberId?: string; name?: string; projects?: string[]; ttlMinutes: number }) => postJson<MintedInvitation>('/api/enrollment', body), onSuccess: () => { void refresh('invitations'); } }),
    // The link's key lives only in the page's own state, as an invitation's does.
    linkGithub: useMutation({ gcTime: 0, mutationFn: (memberId: string) => postJson<{ key: string; expiresAt: number }>(`/api/members/${encodeURIComponent(memberId)}/link-github`) }),
    revokeInvitation: useMutation({ mutationFn: (id: string) => postJson<{ revoked: boolean }>(`/api/enrollment/${encodeURIComponent(id)}/revoke`), onSuccess: () => refresh('invitations') }),
    /**
     * Stops every credential named: a machine's live sign-ins, or one run's.
     * Each is asked for on its own and every answer is kept, so a failure part
     * way through says which stopped and which did not.
     */
    revokeCredentials: useIdentityMutation({
      mutationFn: async (ids: readonly string[]): Promise<RevokeOutcome> => {
        const outcome: RevokeOutcome = { stopped: [], failed: [] };
        for (const id of ids) {
          try {
            const { revoked } = await postJson<{ revoked: boolean }>(`/api/credentials/${encodeURIComponent(id)}/revoke`);
            if (revoked) outcome.stopped.push(id);
          } catch (error) {
            outcome.failed.push({ id, error });
          }
        }
        return outcome;
      },
      onSettled: () => { void refresh('credentials', 'members'); },
    }),
    stopMachine: useIdentityMutation({
      mutationFn: (machineId: string) => postJson<{ revoked: number; revokedBy: string }>(`/api/machines/${encodeURIComponent(machineId)}/stop`),
      onSettled: () => { void refresh('machines', 'members', 'status'); },
    }),
    /** Renames a person, then refreshes every read that names them. */
    renameMember: useMutation({
      mutationFn: ({ memberId, name }: { memberId: string; name: string }) => patchJson<{ memberId: string; name: string }>(`/api/members/${encodeURIComponent(memberId)}`, { name }),
      onSuccess: () => refresh('members', 'attention', 'me', ...MACHINE_NAME_READS),
    }),
    /**
     * Renames a machine, then refreshes every read that names it: the machine
     * lists, the fleet and capture on Today and Health, and the sessions and
     * runs that say where work ran.
     */
    renameMachine: useMutation({
      mutationFn: ({ machineId, name }: { machineId: string; name: string }) =>
        patchJson<{ machineId: string; name: string }>(`/api/machines/${encodeURIComponent(machineId)}`, { label: name }),
      onSuccess: () => refresh(...MACHINE_NAME_READS),
    }),
  };
}
