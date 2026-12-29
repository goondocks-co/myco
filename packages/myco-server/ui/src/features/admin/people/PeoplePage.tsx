/**
 * The people on Settings › People and machines: each person with their role and how they sign in, managed from their
 * row through the dialogs here; the invitations still open; and the sign-ins Myco's own runs used.
 */
import { useState, type ReactNode } from 'react';
import { INVITE_CONTROLS, MEMBER_KEEPS_MACHINES } from '@goondocks/myco-shared/member-protocol';
import {
  ActionMenu, Avatar, Button, Card, CommandBlock, ConfirmDialog, Dialog, DialogCancel, DialogContent, DialogFooter, Disclosure, EmptyState, ErrorState, Input, LoadingState, MoreMenu,
  ShowMore, type ActionMenuItem,
} from '../../../design';
import { NO_SIGN_IN_STOPPED, refusalText, useAccessActions, type useInvitations } from '../../../hooks/use-access';
import { useMe } from '../../../hooks/use-me';
import { usePaged } from '../../../hooks/use-paged';
import { ApiError } from '../../../lib/api';
import { memberName } from '../members';
import type { CredentialRow, InvitationRow, MemberRow, MembershipRow, PersonRow } from '../wire';
import { AddToProjectDialog, type AddTarget } from './AddToProjectDialog';
import { EndMembershipDialog } from './EndMembershipDialog';
import { RenamePersonDialog, type RenameTarget } from './RenameDialog';
import { PersonProjectsDialog, ProjectsLine } from './PersonProjects';
import { mayAddMachineFor } from './may-add-machine';
import { projectsCount, usePlaced } from './placement';
import { invitationExpiry, machinesCount } from './words';
import { agoWords, dateTimeWords } from '@goondocks/myco-shared/time-words';

/**
 * A person's name on this page: the name the server gives them (a label, else
 * their GitHub login); else "You" for the viewer and "A teammate" for anyone
 * else. Never an id.
 */
export function personName(member: PersonRow, viewerId: string | null): string {
  return memberName(member) ?? (member.id === viewerId ? 'You' : 'A teammate');
}

/** `personName` with the signed-in viewer filled in. */
export function usePersonName(): (member: PersonRow) => string {
  const viewerId = useMe().data?.member?.id ?? null;
  return (member) => personName(member, viewerId);
}

const ROLE_WORDS = { owner: 'Owner', admin: 'Admin', member: 'Member' } as const;

/** Said wherever someone becomes an admin. */
const ADMIN_OPENS_ALL = 'Making someone an admin opens every project to them.';

/** A person's line: how they sign in, how many machines write for them and, once people are placed, their projects. */
function personLine(member: MemberRow, placed: boolean): string {
  const signIn = member.linked ? 'Signs in with GitHub' : 'No GitHub account connected yet, so they can’t sign in here';
  return [
    signIn,
    ...(typeof member.liveMachines === 'number' ? [machinesCount(member.liveMachines)] : []),
    ...(placed && typeof member.projects === 'number' ? [projectsCount(member.projects)] : []),
  ].join(' · ');
}

export interface PeopleListProps {
  live: MemberRow[];
  /** People an import from another server listed without access, until the owner re-admits them. */
  held: MemberRow[];
  removed: MemberRow[];
  viewerId: string | null;
  isOwner: boolean;
  ownerMemberId: string | null;
  nameOf: (id: string | null | undefined) => string | null;
  onAddMachine: (memberId: string) => void;
  /** The list's closing row: how another person joins. */
  footer?: ReactNode;
}

/** The people on the server as a member reads them: each by name, and nothing about what anyone may do. */
export function PeopleNames({ people, footer }: { people: readonly PersonRow[]; footer?: ReactNode }) {
  const nameOfPerson = usePersonName();
  return (
    <Card padding="flush" className="flex flex-col divide-y divide-line" role="group" aria-label="Who is on this server?">
      <ul aria-label="Members" className="flex flex-col divide-y divide-line">
        {people.map((person) => (
          <li key={person.id} className="flex items-center gap-s3 px-s4 py-s3" data-person="" data-list-row="person">
            <Avatar name={nameOfPerson(person)} />
            <span className="t-body font-medium text-ink break-words">{nameOfPerson(person)}</span>
          </li>
        ))}
      </ul>
      {footer}
    </Card>
  );
}

/**
 * Each person who can sign in, with their role and how they sign in, and Manage holding what an admin may do to them,
 * each behind its own dialog; the people a restore is holding, and those removed, below.
 */
export function PeopleList({ live, held, removed, viewerId, isOwner, ownerMemberId, nameOf, onAddMachine, footer }: PeopleListProps) {
  const nameOfPerson = usePersonName();
  const actions = useAccessActions();
  const [removing, setRemoving] = useState<MemberRow | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [linking, setLinking] = useState<MemberRow | null>(null);
  const [roleReview, setRoleReview] = useState<MemberRow | null>(null);
  const [roleError, setRoleError] = useState<string | null>(null);
  const [roleConfirmed, setRoleConfirmed] = useState(false);
  const [roleStale, setRoleStale] = useState(false);
  const [readmitting, setReadmitting] = useState<MemberRow | null>(null);
  const [readmitError, setReadmitError] = useState<string | null>(null);
  const readmit = (member: MemberRow) => { setReadmitError(null); actions.changeRole.reset(); setReadmitting(member); };
  const placed = usePlaced();
  const [viewing, setViewing] = useState<MemberRow | null>(null);
  const [adding, setAdding] = useState<AddTarget | null>(null);
  const [ending, setEnding] = useState<MembershipRow | null>(null);
  const [renaming, setRenaming] = useState<RenameTarget | null>(null);
  const self = removing !== null && removing.id === viewerId;
  const removingName = removing === null ? '' : nameOfPerson(removing);

  return (
    <div className="flex flex-col gap-s3">
      <Card padding="flush" className="flex flex-col divide-y divide-line" role="group" aria-label="Who can sign in?">
        {live.length === 0 ? <EmptyState title="Nobody has joined yet." /> : (
          <ul aria-label="Members" className="flex flex-col divide-y divide-line">
            {live.map((member) => (
              <PersonItem
                key={member.id}
                member={member}
                viewerId={viewerId}
                placed={placed}
                actions={[
                  ...(placed ? [{ label: 'Projects', onSelect: () => setViewing(member) }] : []),
                  ...(isOwner || member.id !== ownerMemberId ? [{ label: 'Rename', onSelect: () => setRenaming({ id: member.id, name: nameOfPerson(member), named: memberName(member) !== null }) }] : []),
                  ...(!member.linked && (isOwner || member.id !== ownerMemberId) ? [{ label: 'Connect GitHub', onSelect: () => setLinking(member) }] : []),
                  ...(member.id !== viewerId && mayAddMachineFor(member, isOwner) ? [{ label: `${INVITE_CONTROLS.button} for them`, onSelect: () => onAddMachine(member.id) }] : []),
                  ...(isOwner && member.id !== viewerId ? [{ label: member.role === 'admin' ? 'Make member' : 'Make admin', onSelect: () => { setRoleError(null); setRoleStale(false); setRoleConfirmed(false); actions.changeRole.reset(); setRoleReview(member); } }] : []),
                  ...(member.id !== ownerMemberId && !(isOwner && member.id === viewerId) && (member.role === 'member' || isOwner) ? [{ label: 'Remove', onSelect: () => { setRemoveError(null); actions.revokeMember.reset(); setRemoving(member); } }] : []),
                ]}
              />
            ))}
          </ul>
        )}
        {footer}
      </Card>
      {held.length > 0 && (
        <Card padding="flush">
          <ul aria-label="Waiting to be re-admitted" className="flex flex-col divide-y divide-line">
            {held.map((member) => (
              <li key={member.id} className="flex items-center gap-s3 px-s4 py-s3" data-person-held="">
                <Avatar name={nameOfPerson(member)} />
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="t-body text-ink-2">{nameOfPerson(member)}</span>
                  <span className="t-small text-muted">From another server’s export. They can’t sign in until the owner re-admits them.</span>
                </div>
                {isOwner && <Button onClick={() => readmit(member)}>Re-admit</Button>}
              </li>
            ))}
          </ul>
        </Card>
      )}
      {removed.length > 0 && (
        <Disclosure summary={`Removed (${removed.length})`}>
          <Card padding="flush">
            <ul aria-label="Removed members" className="flex flex-col divide-y divide-line">
              {removed.map((member) => {
                const by = nameOf(member.revokedBy);
                return (
                  <li key={member.id} className="flex items-center gap-s3 px-s4 py-s3">
                    <Avatar name={nameOfPerson(member)} />
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="t-body text-ink-2">{nameOfPerson(member)}</span>
                      <span className="t-small text-muted">Removed {agoWords(member.revokedAt!, Date.now())}{by === null ? '' : ` by ${by}`}{isOwner ? '' : '. The owner can re-admit them.'}</span>
                    </div>
                    {isOwner && <Button onClick={() => readmit(member)}>Re-admit</Button>}
                  </li>
                );
              })}
            </ul>
          </Card>
        </Disclosure>
      )}

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => { if (!open) setRemoving(null); }}
        title={self ? 'Remove yourself?' : `Remove ${removingName}?`}
        description={self
          ? 'This is you. Your machines stop writing, your invitations are withdrawn, the access keys and telemetry keys you made stop working, and you can no longer sign in. Your history stays.'
          : `Their machines stop writing at once, their open invitations are withdrawn,${removing?.role === 'admin' ? ' the access keys and telemetry keys they made stop working,' : ''} and they can no longer sign in. Their history stays. ${MEMBER_KEEPS_MACHINES}`}
        confirmLabel={self ? 'Remove myself' : 'Remove from this server'}
        pending={actions.revokeMember.isPending}
        error={removeError}
        onConfirm={() => {
          if (removing === null) return;
          const target = removing;
          actions.revokeMember.mutate(target.id, {
            onSuccess: () => { setRemoving(null); if (target.id === viewerId) window.location.assign('/'); },
            onError: (err) => setRemoveError(refusalText(err)),
          });
        }}
      />
      <RenamePersonDialog target={renaming} onClose={() => setRenaming(null)} />
      <PersonProjectsDialog member={viewing} name={viewing === null ? '' : nameOfPerson(viewing)} onClose={() => setViewing(null)} onAdd={(memberId) => { setViewing(null); setAdding({ memberId }); }} onRemove={(row) => { setViewing(null); setEnding(row); }} />
      <EndMembershipDialog membership={ending} onClose={() => setEnding(null)} />
      <AddToProjectDialog target={adding} onClose={() => setAdding(null)} />
      <ConnectGithubDialog member={linking} name={linking === null ? '' : nameOfPerson(linking)} onClose={() => setLinking(null)} />
      <ConfirmDialog
        open={roleReview !== null}
        onOpenChange={(open) => { if (!open) { setRoleReview(null); setRoleConfirmed(false); setRoleError(null); setRoleStale(false); } }}
        title={roleReview?.role === 'admin' ? `Make ${roleReview === null ? '' : nameOfPerson(roleReview)} a member?` : `Make ${roleReview === null ? '' : nameOfPerson(roleReview)} an admin?`}
        description={roleReview?.role === 'admin'
          ? 'They will lose server administration powers. Their membership and data stay. Access keys they made for projects they are not in stop working.'
          : 'They will gain server administration powers. Only the owner can change roles or transfer ownership.'}
        confirmLabel={roleReview?.role === 'admin' ? 'Make member' : 'Make admin'}
        confirmDisabled={!roleConfirmed || roleStale}
        pending={actions.changeRole.isPending}
        error={roleError}
        onConfirm={() => {
          if (roleReview === null || !roleConfirmed) return;
          setRoleError(null);
          actions.changeRole.mutate({ memberId: roleReview.id, role: roleReview.role === 'admin' ? 'member' : 'admin', expectedRevision: roleReview.roleRevision }, {
            onSuccess: () => { setRoleReview(null); setRoleConfirmed(false); },
            onError: (failure) => {
              const stale = failure instanceof ApiError && failure.code === 'revision_conflict';
              setRoleConfirmed(false);
              setRoleStale(stale);
              setRoleError(stale ? 'Nothing changed: their role changed while this was open. Close this and review the refreshed person before trying again.' : refusalText(failure));
            },
          });
        }}
      >
        {placed && roleReview !== null && (roleReview.role === 'admin'
          ? <ProjectsLine memberId={roleReview.id} lead="Projects they are in:" then="They lose the others." none="They are in no project, so they will see none until you add them to one." />
          : <p className="t-small text-ink-2">{ADMIN_OPENS_ALL}</p>)}
        <label className="flex items-start gap-s2 t-small"><Input type="checkbox" className="size-s4 shrink-0 px-0" checked={roleConfirmed} onChange={(event) => setRoleConfirmed(event.target.checked)} />I reviewed this role change.</label>
      </ConfirmDialog>
      <ConfirmDialog
        open={readmitting !== null}
        onOpenChange={(open) => { if (!open) setReadmitting(null); }}
        title={`Re-admit ${readmitting === null ? '' : nameOfPerson(readmitting)}?`}
        description={`${readmitting?.linked === false ? 'They come back' : 'They can sign in with their GitHub account again,'} as ${readmitting?.role === 'admin' ? 'an admin' : 'a member'}. Each of their machines needs a new sign-in.`}
        confirmLabel="Re-admit"
        tone="primary"
        pending={actions.changeRole.isPending}
        error={readmitError}
        onConfirm={() => {
          if (readmitting === null) return;
          actions.changeRole.mutate({ memberId: readmitting.id, role: readmitting.role, expectedRevision: readmitting.roleRevision }, {
            onSuccess: () => setReadmitting(null),
            onError: (failure) => setReadmitError(refusalText(failure)),
          });
        }}
      >
        {placed && readmitting !== null && <>
          <ProjectsLine memberId={readmitting.id} lead="Projects they come back to:" none="They come back to no project. They see none until you add them to one." />
          {readmitting.role === 'admin' && <p className="t-small text-ink-2">{ADMIN_OPENS_ALL}</p>}
        </>}
      </ConfirmDialog>
    </div>
  );
}

function PersonItem({ member, viewerId, placed, actions }: { member: MemberRow; viewerId: string | null; placed: boolean; actions: ActionMenuItem[] }) {
  const nameOfPerson = usePersonName();
  const name = nameOfPerson(member);
  const role = ROLE_WORDS[member.effectiveRole ?? member.role];
  const accepted = typeof member.acceptedAt === 'number' ? `Accepted what this server’s machines share on ${dateTimeWords(member.acceptedAt)}` : undefined;
  return (
    <li className="flex flex-col gap-s3 px-s4 py-s4 sm:flex-row sm:items-start sm:justify-between sm:gap-s6" data-person="" data-list-row="person">
      <div className="flex min-w-0 items-start gap-s3">
        <Avatar name={name} />
        <div className="flex min-w-0 flex-col gap-s1">
          <span className="t-body font-medium text-ink break-words">
            {name}
            <span className="t-small font-normal text-muted">{` · ${role}${member.id === viewerId && name !== 'You' ? ' · you' : ''}`}</span>
          </span>
          <span className="t-small text-muted">{personLine(member, placed)}</span>
        </div>
      </div>
      {actions.length === 1 && accepted === undefined && <div className="shrink-0"><Button onClick={actions[0]!.onSelect}>{actions[0]!.label}</Button></div>}
      {(actions.length > 1 || accepted !== undefined) && <div className="shrink-0"><ActionMenu label="Manage" note={accepted} items={actions} /></div>}
    </li>
  );
}

/** A one-time link that connects a GitHub account to a member, sent to them to open. */
function ConnectGithubDialog({ member, name, onClose }: { member: MemberRow | null; name: string; onClose: () => void }) {
  const link = useAccessActions().linkGithub;
  const [issued, setIssued] = useState<{ url: string; expiresAt: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const close = () => { setIssued(null); setError(null); link.reset(); onClose(); };
  return (
    <Dialog open={member !== null} onOpenChange={(open) => { if (!open) close(); }}>
      {member !== null && (
        <DialogContent
          title={issued === null ? `Connect a GitHub account to ${name}` : 'Link ready'}
          description={issued === null
            ? `Creates a one-time link for ${name}. Whoever opens it and signs in with GitHub connects that account to this member, so send it only to them. An earlier link for them stops working.`
            : `Send this link to ${name}. They open it, sign in with GitHub, and confirm; that account is how they sign in here from then on.`}
        >
          {issued === null ? (
            <>
              {error !== null && <p role="alert" className="t-small text-bad">{error}</p>}
              <DialogFooter busy={link.isPending}>
                <DialogCancel />
                <Button
                  variant="primary"
                  pending={link.isPending}
                  onClick={() => {
                    setError(null);
                    link.mutate(member.id, {
                      onSuccess: (answer) => setIssued({ url: `${window.location.origin}/link#${answer.key}`, expiresAt: answer.expiresAt }),
                      onError: (err) => setError(refusalText(err)),
                    });
                  }}
                >
                  Create link
                </Button>
              </DialogFooter>
            </>
          ) : (
            <>
              <CommandBlock caption="The sign-in link:" command={issued.url} />
              <p className="t-small text-muted">It works once and expires {dateTimeWords(issued.expiresAt)}. Keep it private until {name} has used it.</p>
              <DialogFooter><Button variant="primary" onClick={close}>Done</Button></DialogFooter>
            </>
          )}
        </DialogContent>
      )}
    </Dialog>
  );
}

/** Which projects an open invitation puts a new person in. */
const invitedTo = ({ role, projects }: InvitationRow): string =>
  role === 'admin' ? 'as an admin, who sees every project' : projects.length === 0 ? 'to no project yet' : `to ${projects.map((project) => project.name).join(', ')}`;

interface InvitationsProps {
  invitations: ReturnType<typeof useInvitations>;
  viewerId: string | null;
  nameOf: (id: string | null | undefined) => string | null;
  people: PersonRow[];
}

/** The invitations made here that nobody has used yet, each withdrawn from its menu behind a confirm. */
export function Invitations({ invitations, viewerId, nameOf, people }: InvitationsProps) {
  const nameOfPerson = usePersonName();
  const withdraw = useAccessActions().revokeInvitation;
  const [withdrawing, setWithdrawing] = useState<InvitationRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  const forName = (id: string) => {
    const member = people.find((m) => m.id === id);
    if (member === undefined) return 'a member';
    const name = nameOfPerson(member);
    return name === 'A teammate' ? 'a teammate' : name;
  };
  if (invitations.isPending) return <LoadingState label="Reading the invitations" count={1} />;
  if (invitations.isError) return <ErrorState error={invitations.error} onRetry={() => void invitations.refetch()} />;
  const list = invitations.data.invitations;
  const now = Date.now();
  return (
    <>
      {list.length === 0 ? <EmptyState title="No open invitations." /> : (
        <Card padding="flush">
          <ul aria-label="Invitations" className="flex flex-col divide-y divide-line">
            {list.map((invitation) => {
              const by = invitation.createdBy === viewerId ? 'you' : nameOf(invitation.createdBy);
              return (
                <li key={invitation.id} className="flex items-center gap-s3 px-s4 py-s3" data-invitation="">
                  <div className="flex min-w-0 flex-1 flex-col gap-s1">
                    <span className="t-body text-ink break-words">{invitation.memberId === null ? invitation.name ?? 'A new teammate' : `A machine for ${forName(invitation.memberId)}`}</span>
                    <span className="t-small text-muted break-words">{by === null ? '' : `by ${by} · `}{invitationExpiry(invitation.expiresAt, now)}{invitation.memberId === null ? ` · ${invitedTo(invitation)}` : ''}</span>
                  </div>
                  <MoreMenu label="More for this invitation" items={[{ label: 'Withdraw', tone: 'danger', onSelect: () => { setError(null); withdraw.reset(); setWithdrawing(invitation); } }]} />
                </li>
              );
            })}
          </ul>
        </Card>
      )}
      <ConfirmDialog
        open={withdrawing !== null}
        onOpenChange={(open) => { if (!open) setWithdrawing(null); }}
        title="Withdraw this invitation?"
        description="Its link stops working at once, so nobody can join with it. Nothing else changes; you can make a new one any time."
        confirmLabel="Withdraw invitation"
        pending={withdraw.isPending}
        error={error}
        onConfirm={() => {
          if (withdrawing === null) return;
          withdraw.mutate(withdrawing.id, { onSuccess: () => setWithdrawing(null), onError: (err) => setError(refusalText(err)) });
        }}
      />
    </>
  );
}

/** The credentials Myco's runs signed in with, newest first; a live one can be stopped. */
export function RunCredentials() {
  const runs = usePaged<CredentialRow>(['credentials', 'run'], '/api/credentials?purpose=run&limit=50', { freshness: 'still' });
  const stop = useAccessActions().revokeCredentials;
  const [stopping, setStopping] = useState<CredentialRow | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (runs.isPending) return <LoadingState label="Reading Myco’s runs" count={1} />;
  if (runs.error !== null && runs.rows.length === 0) return <ErrorState error={runs.error} onRetry={runs.retry} />;
  if (runs.rows.length === 0) return <Card><EmptyState title="Myco hasn’t run a task yet." className="py-0" /></Card>;
  const liveCount = runs.rows.filter((c) => c.live).length;
  const now = Date.now();
  return (
    <>
      <Disclosure summary={`${runs.rows.length.toLocaleString()} ${runs.rows.length === 1 ? 'run' : 'runs'}, ${liveCount.toLocaleString()} still signed in`}>
        <Card padding="flush">
          <ul aria-label="Sign-ins of Myco’s runs" className="flex flex-col divide-y divide-line">
            {runs.rows.map((credential) => (
              <li key={credential.id} className="flex items-center gap-s3 px-s4 py-s2" data-run-credential="">
                <span className="min-w-0 flex-1 t-small text-ink-2">
                  A run started {agoWords(credential.lineageStartedAt, now)} · {credential.live ? 'allowed to write' : 'stopped'}
                </span>
                {credential.live && (
                  <MoreMenu label="More for this run" items={[{ label: 'Stop', tone: 'danger', onSelect: () => { setError(null); stop.reset(); setStopping(credential); } }]} />
                )}
              </li>
            ))}
          </ul>
        </Card>
        {(runs.hasMore || runs.isFetchingMore) && <ShowMore shown={runs.rows.length} noun="runs" hasMore={runs.hasMore} pending={runs.isFetchingMore} onMore={runs.more} />}
      </Disclosure>
      <ConfirmDialog
        open={stopping !== null}
        onOpenChange={(open) => { if (!open) setStopping(null); }}
        title="Stop this run’s sign-in?"
        description="The run can no longer write. What it already wrote stays."
        confirmLabel="Stop its sign-in"
        pending={stop.isPending}
        error={error}
        onConfirm={() => {
          if (stopping === null) return;
          setError(null);
          stop.mutate([stopping.id], {
            onSuccess: ({ stopped, failed }) => {
              if (failed.length > 0) setError(refusalText(failed[0]!.error));
              else if (stopped.length > 0) setStopping(null);
              else setError(NO_SIGN_IN_STOPPED);
            },
            onError: (err) => setError(refusalText(err)),
          });
        }}
      />
    </>
  );
}
