import { dateTimeWords } from '@goondocks/myco-shared/time-words';
import { useState } from 'react';
import { INVITE_CONTROLS } from '@goondocks/myco-shared/member-protocol';
import { ActionLink, Button, Disclosure, ErrorState, Link, LoadingState, ShowMore, StatusChip, type Tone } from '../../../design';
import { useInvitations, useManagedMembers, useMembers } from '../../../hooks/use-access';
import { permissionOf, useMe } from '../../../hooks/use-me';
import { useRunnerPages } from '../../../hooks/use-fleet';
import { useSignals } from '../../../hooks/use-signals';
import { useStatus } from '../../../hooks/use-status';
import type { RunnerRow } from '../../../lib/api';
import { harnessLabel } from '../../../lib/harness';
import { machinePath, PLACEMENT_PATH, runnerMachinePath, SETTINGS_SECTIONS } from '../../../routes/nav';
import { AddRow, AdminSection, ListRow, RowCard } from '../AdminFrame';
import { releaseAge, reportedReleases, runnersByMachine, useMachines, type Machine } from '../machines';
import { machineVerdict } from '../machine/words';
import { signalWords } from '../../signals/words';
import { peopleOf, useMemberNames } from '../members';
import { InviteDialog, type InviteTarget } from '../people/InviteDialog';
import { Invitations, PeopleList, PeopleNames, personName } from '../people/PeoplePage';
import { isPlaced, usePlacement } from '../people/placement';
import { YourProjects } from '../people/YourProjects';
import { mayAddMachineFor } from '../people/may-add-machine';
import { Sharing } from './Sharing';

/** Where People and machines' sign-in list sits, where an older link to Sign-in and access lands. */
export const SIGN_IN_ANCHOR = 'sign-in';
/** Where each part of People and machines sits on its page. */
export const PEOPLE_ANCHORS = { signIn: SIGN_IN_ANCHOR, invitations: 'invitations', projects: 'your-projects', machines: 'machines' } as const;
const OWNER_ACTIONS = `${SETTINGS_SECTIONS.find((section) => section.id === 'advanced')!.to}#owner-actions`;
const VERDICT_TONE: Readonly<Record<string, Tone>> = { ok: 'ok', warn: 'warn', bad: 'bad' };

/** "Who can sign in?": each person with their role and how they sign in, managed from their row, and inviting another. */
function WhoCanSignIn({ onInvite, onAddMachine }: { onInvite: () => void; onAddMachine: (memberId: string) => void }) {
  const me = useMe();
  const viewerId = me.data?.member?.id ?? null;
  const isOwner = permissionOf(me.data, 'roles').allowed;
  const members = useManagedMembers();
  const nameOf = useMemberNames();
  const people = peopleOf(members.data?.members ?? []);
  const live = people.filter((m) => m.revokedAt === null);
  const placement = usePlacement();
  return (
    <AdminSection id={SIGN_IN_ANCHOR} title="Who can sign in?" description="Myco’s own work signs in as Myco, which is not listed.">
      {members.isError && <ErrorState error={members.error} onRetry={() => void members.refetch()} />}
      {members.isPending ? <RowCard><LoadingState label="Reading the members" count={2} /></RowCard> : members.isSuccess && (
        <PeopleList
          live={live}
          held={people.filter((m) => m.revokedAt !== null && m.awaitingAdmission === true)}
          removed={people.filter((m) => m.revokedAt !== null && m.awaitingAdmission !== true)}
          viewerId={viewerId}
          isOwner={isOwner}
          ownerMemberId={people.find((member) => member.effectiveRole === 'owner')?.id ?? null}
          nameOf={nameOf}
          onAddMachine={onAddMachine}
          footer={<AddRow words="A teammate joins from a link you send, which can put them in projects. Once they have, connect their GitHub account so they can sign in here too."><Button variant="primary" onClick={onInvite}>{INVITE_CONTROLS.invite}</Button></AddRow>}
        />
      )}
      <UnsavedNames />
      {placement.isError && <ErrorState error={placement.error} onRetry={() => void placement.refetch()}><p>Couldn’t read who is in which project.</p></ErrorState>}
      {isPlaced(placement.data) && <ActionLink to={PLACEMENT_PATH}>Review who is in which project →</ActionLink>}
    </AdminSection>
  );
}

/** Names Myco could not save at sign-in, which it tries again by itself. */
function UnsavedNames() {
  const unsaved = useSignals({ enabled: true }).data?.items.find((item) => item.kind === 'member_naming_failed');
  if (unsaved === undefined) return null;
  const { title, detail } = signalWords(unsaved, Date.now(), () => null);
  return <p className="max-w-measure t-small text-muted">{title}. {detail}</p>;
}

/** "Who is on this server?": the same list as a member reads it, by name. */
function WhoIsHere() {
  const members = useMembers();
  return (
    <AdminSection id={SIGN_IN_ANCHOR} title="Who is on this server?" description="The people who use this server. Each member sees only the projects they are in.">
      {members.isError && <ErrorState error={members.error} onRetry={() => void members.refetch()} />}
      {members.isPending ? <RowCard><LoadingState label="Reading the members" count={2} /></RowCard> : members.isSuccess && (
        <PeopleNames people={peopleOf(members.data.members)} footer={<AddRow words="An admin invites a teammate and changes who can do what." />} />
      )}
    </AdminSection>
  );
}

/** That a machine is behind the server, for its line; null when it is not, or when what it runs is not known. */
function behindWords(reported: readonly string[], serving: string | undefined): string | null {
  const age = releaseAge(reported, serving);
  return typeof age === 'object' ? `runs ${age.older}, older than this server’s ${serving}` : null;
}

/** One machine: what it captures, whether it also runs Myco's work, its verdict, and Manage, which opens its page. */
function MachineRow({ machine, runners, runnersKnown, owner, alike, serving }: { machine: Machine; runners: readonly RunnerRow[]; runnersKnown: boolean; owner: string | null; alike: boolean; serving: string | undefined }) {
  const nameOf = useMemberNames();
  const verdict = machineVerdict(machine, runners, Date.now(), nameOf, runnersKnown);
  const live = runners.filter((runner) => runner.state !== 'removed');
  const line = [
    owner,
    alike ? `first signed in ${dateTimeWords(machine.firstSeenAt)}` : null,
    machine.standing !== 'allowed' ? 'stopped capturing' : machine.capturedAgents.length === 0 ? 'has not captured an agent lately' : `captures ${machine.capturedAgents.map(harnessLabel).join(', ')}`,
    !runnersKnown ? 'whether it runs Myco’s work is unknown' : live.length > 0 ? `runs Myco’s work as ${live.map((runner) => runner.name).join(' and ')}` : null,
    behindWords(reportedReleases(machine, live), serving),
  ].filter(Boolean).join(' · ');
  return (
    <ListRow id={machine.machineId === null ? undefined : `machine-${machine.machineId}`} data="machine" name={machine.name} line={line.charAt(0).toUpperCase() + line.slice(1)}>
      <StatusChip tone={VERDICT_TONE[verdict.tone] ?? 'neutral'}>{verdict.label}</StatusChip>
      {machine.machineId !== null && <ActionLink to={machinePath(machine.machineId)}>Manage</ActionLink>}
    </ListRow>
  );
}

/**
 * "Machines": every machine an admin may see, or a member's own, page by page, each leading to its page; the former
 * ones folded below; to an admin, the runners that are machines of their own once every machine is read; and adding one,
 * where `onAdd` says there is someone to add it for and `addsOwn` whether that can be the viewer.
 */
function Machines({ onAdd, addsOwn }: { onAdd: (() => void) | null; addsOwn: boolean }) {
  const me = useMe();
  const viewerId = me.data?.member?.id ?? null;
  const isAdmin = permissionOf(me.data, 'people').allowed;
  const nameOf = useMemberNames();
  const machines = useMachines();
  const serving = useStatus().data?.release;
  const runners = useRunnerPages({ all: true });
  const runnersKnown = runners.query.isSuccess && !runners.query.hasNextPage;
  const byMachine = runnersByMachine(runners.runners);
  const runnersOf = (machine: Machine) => (machine.machineId === null ? [] : byMachine.get(machine.machineId) ?? []);
  const owner = (machine: Machine) => (machine.memberId === viewerId ? null : `${nameOf(machine.memberId) ?? 'a teammate'}’s`);
  // A machine whose sign-ins stopped stays among the live ones while a runner on it still takes work.
  const live = machines.machines.filter((machine) => machine.standing === 'allowed' || runnersOf(machine).length > 0);
  const former = machines.machines.filter((machine) => !live.includes(machine));
  const claimed = new Set(machines.machines.map((machine) => machine.machineId));
  const read = !machines.isPending && machines.error == null;
  const allRead = read && !machines.hasMore;
  // Runners on machines nobody signed in on: one row per bound machine, and one per registration with none bound.
  const ownOnly = isAdmin && allRead && runnersKnown ? [...byMachine].filter(([key]) => !claimed.has(key)) : [];
  // Machines of one name are told apart by when each first signed in, until somebody renames one.
  const alike = (machine: Machine) => machines.machines.some((other) => other !== machine && other.name === machine.name && other.memberId === machine.memberId);
  const row = (machine: Machine) => <MachineRow key={machine.key} machine={machine} runners={runnersOf(machine)} runnersKnown={runnersKnown} owner={owner(machine)} alike={alike(machine)} serving={serving} />;
  return (
    <AdminSection id={PEOPLE_ANCHORS.machines} title={isAdmin ? 'Machines' : 'Your machines'} description={isAdmin ? 'Each machine that signed in or runs Myco’s work, whose it is, and what it is doing.' : 'The machines you signed in from, and what each is doing.'}>
      {machines.error != null && <ErrorState error={machines.error} onRetry={machines.retry} />}
      {runners.query.error != null && <ErrorState error={runners.query.error} onRetry={() => void (runners.query.isFetchNextPageError ? runners.query.fetchNextPage() : runners.query.refetch())}><p>Which machines run Myco’s work couldn’t be read.</p></ErrorState>}
      <RowCard label="Machines">
        {machines.isPending && <LoadingState label="Reading the machines" count={2} />}
        {live.map(row)}
        {ownOnly.map(([key, group]) => {
          const verdict = machineVerdict(null, group);
          const first = group[0]!;
          const behind = behindWords(reportedReleases(null, group), serving);
          return (
            <ListRow key={key} id={first.machineId === null ? `runner-${first.id}` : `machine-${first.machineId}`} data="runner-machine" name={group.map((runner) => runner.name).join(' and ')}
              line={`Runs Myco’s work${group.length > 1 ? ` as ${group.length} runners` : ''}; nobody signed in on it to capture${behind === null ? '' : `; ${behind}`}`}>
              <StatusChip tone={VERDICT_TONE[verdict.tone] ?? 'neutral'}>{verdict.label}</StatusChip>
              <ActionLink to={first.machineId === null ? runnerMachinePath(first) : machinePath(first.machineId)}>Manage</ActionLink>
            </ListRow>
          );
        })}
        {(machines.hasMore || machines.isFetchingMore) && (
          <div className="flex flex-col gap-s2 px-s4 py-s3">
            {isAdmin && <p className="t-small text-muted">Runners that are machines of their own are listed once every machine is read.</p>}
            <ShowMore shown={machines.machines.length} noun="machines" hasMore={machines.hasMore} pending={machines.isFetchingMore} onMore={machines.more} />
          </div>
        )}
        {allRead && live.length === 0 && ownOnly.length === 0 && <p className="px-s4 py-s4 t-small text-muted">{isAdmin ? 'No machine can write here now.' : 'None of your machines can write here now.'}</p>}
        {former.length > 0 && (
          <div className="px-s4 py-s3">
            <Disclosure summary={`Former machines (${former.length.toLocaleString()})`}>
              <div className="flex flex-col divide-y divide-line" aria-label="Former machines">{former.map(row)}</div>
            </Disclosure>
          </div>
        )}
        {isAdmin
          ? <AddRow words={`A machine you add signs in from a one-time link and starts capturing what its agents do.${addsOwn ? '' : ` For a machine of your own, run myco login ${window.location.origin} on it and approve its code.`}`}>{onAdd !== null && <Button onClick={onAdd}>{INVITE_CONTROLS.button}</Button>}</AddRow>
          : <AddRow words={`To add a machine, an admin creates a one-time link here with ${INVITE_CONTROLS.button}; you run myco login with it on the new machine.`} />}
      </RowCard>
    </AdminSection>
  );
}

/**
 * People and machines: the machines that write here or run Myco's work, each leading to what manages it, and who is
 * on the server, and the viewer's own projects; to an admin, who can sign in and as what and the open invitations.
 */
export function PeopleAndMachines() {
  const me = useMe();
  const viewerId = me.data?.member?.id ?? null;
  const isAdmin = permissionOf(me.data, 'people').allowed;
  const isOwner = permissionOf(me.data, 'roles').allowed;
  const members = useManagedMembers();
  const invitations = useInvitations({ enabled: isAdmin });
  const nameOf = useMemberNames();
  const [invite, setInvite] = useState<InviteTarget | null>(null);
  const all = peopleOf(members.data?.members ?? []);
  const choices = all.filter((member) => member.revokedAt === null && mayAddMachineFor(member, isOwner))
    .map((member) => ({ id: member.id, name: personName(member, viewerId) }))
    .sort((a, b) => Number(b.id === viewerId) - Number(a.id === viewerId));
  return (
    <>
      {isAdmin ? <WhoCanSignIn onInvite={() => setInvite({ kind: 'invite' })} onAddMachine={(memberId) => setInvite({ kind: 'machine', memberId })} /> : <WhoIsHere />}
      {isAdmin && (
        <AdminSection id={PEOPLE_ANCHORS.invitations} title="Open invitations" description="Links made here that nobody has used yet. Each works once.">
          <Invitations invitations={invitations} viewerId={viewerId} nameOf={nameOf} people={all} />
        </AdminSection>
      )}
      <YourProjects id={PEOPLE_ANCHORS.projects} />
      <Machines onAdd={choices.length === 0 ? null : () => setInvite({ kind: 'machine' })} addsOwn={isOwner} />
      <Sharing />
      {isAdmin && (
        <p className="t-small text-muted" data-owner-actions="">
          Handing on ownership, and taking ownership of raw data with no known uploader, are under <Link to={OWNER_ACTIONS}>Advanced › Owner actions</Link>.
        </p>
      )}
      {isAdmin && <InviteDialog target={invite} onClose={() => setInvite(null)} people={choices} />}
    </>
  );
}
