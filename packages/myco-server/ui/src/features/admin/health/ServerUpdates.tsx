import { count } from '@goondocks/myco-shared/count-words';
import { useState } from 'react';
import { RELEASE_CHANNELS } from '@goondocks/myco-shared/member-protocol';
import { serverCommand, serverTarget } from '@goondocks/myco-shared/server-update-words';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { ActionLink, Button, CommandBlock, ConfirmDialog, Link, ReadState, StatusChip } from '../../../design';
import { useMe } from '../../../hooks/use-me';
import { updateOpen, useServerUpdate, useServerUpdateActions } from '../../../hooks/use-server-update';
import { useSettings } from '../../../hooks/use-settings';
import { HEALTH_ANCHORS, machinePath, MACHINES_ADDRESS } from '../../../routes/nav';
import { AdminSection, ListRow, RowCard } from '../AdminFrame';
import { useMachineClaim } from '../machine/reads';
import { useMachineAges } from '../machines';
import { useMemberNames } from '../members';
import type { LeafField } from '../settings/catalogue';
import { LeafControl } from '../settings/LeafControl';
import {
  automaticNote, canAskToLook, cancelWords, CHANNEL_NOTE, leavesRequests, LOOK_INSTALLS, newerRelease, OPERATOR, outOfContact, releaseName, releaseWords, requestWords, runningJobsWords, updateRefusal, upToDate, waitingLookWords,
} from './update-words';
import type { ServerUpdateState } from './wire';

/**
 * "Server updates": the release this server runs and the newest seen, with Update now; the machine that keeps it up to
 * date; what the last request did, with Cancel while it waits; how many machines are behind; and the automatic switch
 * and channel, which are edited here alone.
 */
export function ServerUpdates({ now }: { now: number }) {
  const update = useServerUpdate();
  return (
    <AdminSection id={HEALTH_ANCHORS.updates} title="Server updates" description="Which release this server runs, what keeps it up to date, and what the last update did.">
      <ReadState data={update.data} pending={update.isPending} error={update.error} onRetry={() => void update.refetch()} label="server updates">
        {(state) => <Updates state={state} now={now} />}
      </ReadState>
    </AdminSection>
  );
}

function Updates({ state, now }: { state: ServerUpdateState; now: number }) {
  const claim = useMachineClaim(state.operator?.machineId ?? null);
  const machine = claim.data?.named === true ? claim.data.name : null;
  // Only a machine that was read can be said to have no name.
  const called = machine ?? (claim.data != null ? 'a machine with no name' : 'one machine');
  const command = serverCommand('update', serverTarget(state.target)), names = { machine, now, member: () => '' };
  const look = waitingLookWords(state, names);
  const told = [look?.command, state.lastRequest === null ? null : requestWords(state.lastRequest, state, names).command].includes(command);
  return (
    <RowCard label="Server updates">
      <Release state={state} machine={machine} now={now} />
      <Operator operator={state.operator} command={command} told={told} waits={look !== null || state.lastRequest?.state === 'pending'} called={called} unread={claim.isError && claim.data === undefined ? () => void claim.refetch() : null} manual={state.manualUpdate !== undefined} now={now} />
      <LastRequest state={state} machine={machine} now={now} />
      <OlderMachines release={state.release} />
      <Preferences state={state} />
    </RowCard>
  );
}

/** The release in use, what the last look found, a look that waits, Look now, and Update now while one is newer and nothing is open. */
function Release({ state, machine, now }: { state: ServerUpdateState; machine: string | null; now: number }) {
  const { request, look } = useServerUpdateActions();
  const waiting = waitingLookWords(state, { machine, now });
  const newer = newerRelease(state), mayLook = canAskToLook(state) && !updateOpen(state);
  const { channel, manualUpdate } = state;
  const target = newer !== null && !updateOpen(state) && manualUpdate === undefined && state.operator !== null && !leavesRequests(state) && typeof channel === 'string' ? { release: newer, channel } : null;
  const jobs = target === null ? null : runningJobsWords(state);
  return (
    <ListRow
      data="release"
      name={`This server runs ${releaseName(state.release)}`}
      line={<div className="flex flex-col gap-s2">
        <p>{releaseWords(state, { machine, now })}</p>
        {waiting !== null && <p data-look="waiting">{waiting.detail}</p>}
        {waiting !== null && waiting.command !== null && <CommandBlock command={waiting.command} caption={`To look now, run this on ${machine ?? OPERATOR}. It installs what it finds:`} />}
        {manualUpdate !== undefined && <p>{manualUpdate}</p>}
        {mayLook && state.automatic && <p data-look="installs">{LOOK_INSTALLS}</p>}
        {jobs !== null && <p data-running-jobs="">{jobs}</p>}
        {request.error !== null && <p role="alert" className="text-bad">{updateRefusal(request.error, state)}</p>}
        {look.error !== null && <p role="alert" className="text-bad">{updateRefusal(look.error, state)}</p>}
      </div>}
    >
      {newer !== null ? <StatusChip tone="warn">Update available</StatusChip> : upToDate(state, now) ? <StatusChip tone="ok">Up to date</StatusChip> : null}
      {mayLook && <Button size="sm" pending={look.isPending} onClick={() => look.mutate()}>Look for a new release</Button>}
      {target !== null && <Button size="sm" variant="primary" pending={request.isPending} onClick={() => request.mutate(target)}>Update now</Button>}
    </ListRow>
  );
}

/** The machine that keeps the server up to date and when it was last in contact, or how to give the server one. */
function Operator({ operator, command, told, waits, called, unread, manual, now }: {
  operator: ServerUpdateState['operator']; command: string; /** Another row already shows the command. */ told: boolean; /** Something waits, and says itself whether this machine picks it up. */ waits: boolean; called: string; /** Reads its name again, once that read failed. */ unread: (() => void) | null; manual: boolean; now: number;
}) {
  if (operator === null) {
    return (
      <ListRow data="operator" name="No machine keeps this server up to date"
        line={manual ? 'It is updated by hand.' : <CommandBlock command={command} caption="To give it one, run this on the machine that set this server up:" />} />
    );
  }
  const leaves = leavesRequests({ operator }) && !(waits && told);
  const seen = `${operator.lastSeenAt === null ? 'It has not been in contact yet.' : `Last in contact ${agoWords(operator.lastSeenAt, now)}.`}${unread === null ? '' : ' Its name couldn’t be read.'}`;
  return (
    <ListRow data="operator" name={<>Kept up to date by <Link to={machinePath(operator.machineId)}>{called}</Link></>}
      line={manual || !(leaves || (outOfContact(operator, now) && !told)) ? seen : <div className="flex flex-col gap-s2">
        <p>{seen}</p>
        {leaves && <p data-pickup="off">It doesn’t pick up requests made here. The update command, run there, asks whether to pick them up from now on.</p>}
        {!told && <CommandBlock command={command} caption={leaves ? 'To update the server, run this there:'
          : 'It looks for updates while an agent is used on it. To update the server now, run this there:'} />}
      </div>}>
      {unread !== null && <Button size="sm" variant="ghost" onClick={unread}>Retry</Button>}
    </ListRow>
  );
}

/** What was last asked for and how it went, with Cancel while it waits. */
function LastRequest({ state, machine, now }: { state: ServerUpdateState; machine: string | null; now: number }) {
  const viewer = useMe().data?.member?.id;
  const nameOf = useMemberNames();
  const { cancel } = useServerUpdateActions();
  const [asking, setAsking] = useState<{ id: string; release: string } | null>(null);
  const last = state.lastRequest;
  const member = (id: string) => (id === viewer ? 'you' : nameOf(id) ?? 'a teammate');
  const words = last === null ? null : requestWords(last, state, { machine, now, member });
  return <>
    {last === null || words === null
      ? <ListRow data="last-update" name="No update has been asked for yet" line="Once one has been, this says how it went." />
      : (
        <ListRow data="last-update" name={words.title} line={<div className="flex flex-col gap-s2">
          <p>{words.detail}</p>
          {words.command !== null && <CommandBlock command={words.command} caption={`Run this on ${machine ?? OPERATOR}:`} />}
        </div>}>
          <StatusChip tone={words.tone}>{words.answer}</StatusChip>
          {last.state === 'pending' && <Button size="sm" onClick={() => { cancel.reset(); setAsking({ id: last.id, release: last.release }); }}>Cancel</Button>}
        </ListRow>
      )}
    <ConfirmDialog
      open={asking !== null}
      onOpenChange={(open) => { if (!open) setAsking(null); }}
      title="Cancel this update?"
      description={cancelWords(asking?.release ?? '', state)}
      confirmLabel="Cancel the update"
      cancelLabel="Keep it waiting"
      pending={cancel.isPending}
      error={cancel.error === null ? null : updateRefusal(cancel.error, state)}
      onConfirm={() => { if (asking !== null) cancel.mutate(asking.id, { onSuccess: () => setAsking(null) }); }}
    />
  </>;
}


/** How many machines reported a release older than the server's, and how many have reported none to compare. */
function OlderMachines({ release }: { release: string }) {
  const ages = useMachineAges(release);
  if (ages.error !== null) return <ListRow data="older-machines" name="Couldn’t check the machines" line="Which release each machine runs couldn’t be read."><Button size="sm" variant="ghost" onClick={ages.retry}>Retry</Button></ListRow>;
  if (ages.counts === null) return <ListRow data="older-machines" name="Machines" line="Checking which release each one runs." />;
  const { older, unknown } = ages.counts;
  const unread = unknown === 0 ? '' : ` The release of ${count(unknown, 'machine is', 'machines is')} unknown.`;
  return (
    <ListRow data="older-machines"
      name={older === 0 ? 'No machine reports an older release' : `${count(older, 'machine runs', 'machines run')} an older release than this server`}
      line={release === 'source' ? 'A development build has no release to compare machines with.' : `${older === 0 ? '' : 'Update each with myco update on that machine.'}${unread}`.trim()}>
      <ActionLink to={MACHINES_ADDRESS}>See the machines</ActionLink>
    </ListRow>
  );
}

const CHANNEL_LABELS = { stable: 'Stable', beta: 'Beta', alpha: 'Alpha' } as const;

/** The automatic switch and the channel, with the revision and refusals every other setting has. */
function Preferences({ state }: { state: ServerUpdateState }) {
  const settings = useSettings();
  const fields: LeafField[] = [
    { leaf: 'server.update.automatic', label: 'Automatic updates', kind: 'toggle', note: automaticNote(state) },
    { leaf: 'server.update.channel', label: 'Release channel', kind: 'select', options: RELEASE_CHANNELS, optionLabels: CHANNEL_LABELS, note: CHANNEL_NOTE },
  ];
  return (
    <ReadState data={settings.data} pending={settings.isPending} error={settings.error} onRetry={() => void settings.refetch()} label="update settings">
      {(answer) => fields.map((field) => <LeafControl key={field.leaf} field={field} row={answer.leaves.find((row) => row.leaf === field.leaf)} />)}
    </ReadState>
  );
}
