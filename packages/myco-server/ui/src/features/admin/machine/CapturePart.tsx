import { useEffect, useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { REJOIN_FOR_ADMIN } from '@goondocks/myco-shared/member-protocol';
import type { SignalKind } from '@goondocks/myco-shared/signals';
import { ranSinceHookRepair } from '@goondocks/myco-shared/hook-trust';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { Button, CommandBlock, ErrorState, StatusChip } from '../../../design';
import { useIsAdmin } from '../../../hooks/use-me';
import { useSignals } from '../../../hooks/use-signals';
import { useProjects } from '../../../hooks/use-projects';
import { useStatus } from '../../../hooks/use-status';
import { useUncaptured } from '../../../hooks/use-uncaptured';
import { fetchJson } from '../../../lib/api';
import { harnessLabel } from '../../../lib/harness';
import { live } from '../../../lib/live';
import { ConnectDialog, connectedWords, WaitingItems } from '../../today/Repositories';
import type { UncapturedRootItem } from '../../today/wire';
import { count, harnessHealthWords } from '../../today/words';
import { AdminSection, RowCard, SettingRow } from '../AdminFrame';
import type { Machine } from '../machines';
import { ActivityDialog } from '../people/ActivityDialog';
import { AUTO_JOIN_ROOTS_LEAF, MachineSettingsDialog } from '../people/MachineSettingsDialog';

interface MachineLeafRow { leaf: string; effective?: unknown }

/** The repositories waiting on one of the viewer's own machines, from every page of the waiting list; another's is never asked for. */
function useWaitingOn(machineId: string, own: boolean) {
  const query = useUncaptured({ enabled: own });
  const { hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } = query;
  useEffect(() => { if (own && hasNextPage && !isFetchingNextPage && !isFetchNextPageError) void fetchNextPage(); }, [own, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage]);
  const items = useMemo(() => (query.data?.items ?? []).filter((item) => item.machineId === machineId), [query.data, machineId]);
  const groups = useMemo(() => (query.data?.groups ?? []).filter((group) => group.machineId === machineId), [query.data, machineId]);
  const remoteless = useMemo(() => (query.data?.remoteless ?? []).filter((group) => group.machineId === machineId), [query.data, machineId]);
  return { query, items, groups, remoteless, complete: query.isSuccess && !hasNextPage };
}

/**
 * What the machine captures: the agents set up on it and their state, the folders whose repositories it captures by
 * themselves and anything waiting outside them, and when it last captured. A machine with no sign-in captures nothing.
 */
export function CapturePart({ claim, viewerId }: { claim: Machine | null; viewerId: string | null }) {
  const admin = useIsAdmin();
  return (
    <AdminSection id="capture" title="What does it capture?">
      <RowCard label="What does it capture?">
        {claim === null ? (
          <SettingRow
            label={admin ? 'Nothing' : 'Nothing of yours'}
            note={admin
              ? 'No one signed in on this machine to capture, so it sends no sessions. That’s usual for a machine that only does Myco’s work.'
              : 'None of your sign-ins are on this machine, so nothing it does is captured for you.'}
            control={<span />}
          />
        ) : <Captures claim={claim} viewerId={viewerId} />}
      </RowCard>
    </AdminSection>
  );
}

function Captures({ claim, viewerId }: { claim: Machine; viewerId: string | null }) {
  const [activity, setActivity] = useState(false);
  const projects = useProjects();
  const now = Date.now();
  const projectName = (id: string) => projects.data?.projects.find((project) => project.projectId === id)?.name ?? null;
  const signedIn = claim.standing === 'allowed';
  const forProjects = claim.capturedProjects.map(projectName).filter((name): name is string => name !== null);
  return (
    <>
      {signedIn ? <Agents claim={claim} own={claim.memberId === viewerId} /> : (
        <SettingRow
          stacked
          label="Nothing now"
          note={`It’s no longer signed in, so it captures nothing. What it sent is kept. ${REJOIN_FOR_ADMIN}`}
          control={<CommandBlock command={`myco login ${window.location.origin}`} className="w-full" />}
        />
      )}
      {signedIn && <Folders claim={claim} viewerId={viewerId} />}
      <SettingRow
        setting="machine-last-capture"
        label="Last captured"
        note={claim.lastCaptureAt === null
          ? (claim.facts === 'building' ? 'Not known yet: the server is still gathering when each machine last captured.' : 'Nothing from it lately.')
          : `${agoWords(claim.lastCaptureAt, now)}.${forProjects.length === 0 ? '' : ` Recently it captured for ${forProjects.join(', ')}.`}`}
        control={claim.machineId === null ? <span /> : <Button size="sm" onClick={() => setActivity(true)}>What it sent</Button>}
      />
      <ActivityDialog target={activity && claim.machineId !== null ? { name: claim.name, machineId: claim.machineId, bytesWritten: claim.bytesWritten } : null} onClose={() => setActivity(false)} />
    </>
  );
}

/** What the server checks of the agents on a machine. */
const AGENT_CHECKS: readonly SignalKind[] = ['harness_needs_repair', 'harness_capture_silent'];

/**
 * The agents set up on it, each with its state as the machine last reported it, and the ones that sent something lately.
 * Whether one needs its person is the server's to say, as it is wherever that is asked, and until it has, none is said to work.
 */
function Agents({ claim, own }: { claim: Machine; own: boolean }) {
  const status = useStatus();
  const admin = useIsAdmin();
  const signals = useSignals({ enabled: admin || own, of: admin ? 'server' : 'mine' });
  const facts = (status.data?.harnesses ?? []).filter((fact) => fact.machineId === claim.machineId);
  const failed = status.isError || status.data?.unavailable?.includes('installedAgents') === true;
  // One whose tools are ready, or wait only for its first run, needs nothing and is only counted.
  const remarks = facts.filter((fact) => fact.state !== 'ready' && (fact.state !== 'trust_required' || ranSinceHookRepair(fact)));
  const unread = signals.isError || signals.data?.unavailable.some(({ kind }) => AGENT_CHECKS.includes(kind)) === true;
  const checked = signals.data !== undefined && !unread;
  const open = (signals.data?.items ?? []).filter((item) => 'machineId' in item && item.machineId === claim.machineId);
  const needing = open.filter((item) => item.standing === 'needs_person');
  const sending = claim.capturedAgents.map(harnessLabel);
  const label = status.isPending ? 'Reading its agents…'
    : failed ? 'Which agents are set up on it couldn’t be read'
    : facts.length === 0 ? (sending.length === 0 ? 'No agent setup reported' : `${sending.length === 1 ? 'One agent' : `${sending.length} agents`} sending, no setup reported`)
    : !checked ? `${facts.length === 1 ? 'One agent' : `${facts.length} agents`} on it${unread ? '. Whether they work couldn’t be checked' : ', as it reported'}`
    : `${open.length === 0 ? (facts.length === 1 ? 'One agent' : `${facts.length} agents`) : `${facts.length - open.length} of ${count(facts.length, 'agent')}`} working, as it reported`;
  return (
    <SettingRow
      setting="machine-agents"
      label={label}
      note={sending.length === 0 ? 'No coding agent on it has sent anything lately.' : `Sending lately: ${sending.join(', ')}.`}
      details={remarks.length === 0 ? (failed ? <ErrorState error={status.error ?? new Error('installed agents unavailable')} onRetry={() => void status.refetch()} /> : undefined) : (
        <ul className="flex flex-col gap-s1 t-meta text-faint" aria-label="Agents to look at on it" data-machine-agents="">
          {remarks.map((fact) => <li key={fact.id}>{harnessHealthWords({ ...fact, machineName: 'this machine' })}</li>)}
        </ul>
      )}
      control={facts.length === 0 ? <span /> : unread ? <Button size="sm" onClick={() => void signals.refetch()}>Check again</Button> : !checked ? <span /> : open.length === 0 ? <StatusChip tone="ok">All set up</StatusChip> : needing.length === 0 ? <StatusChip>Not all working</StatusChip> : <StatusChip tone="warn">{needing.length === 1 ? 'One needs you' : `${needing.length} need you`}</StatusChip>}
    />
  );
}

/** The folders whose repositories it captures by themselves, what waits outside them, and changing them, for its member. */
function Folders({ claim, viewerId }: { claim: Machine; viewerId: string | null }) {
  const own = claim.memberId === viewerId && claim.machineId !== null;
  const admin = useIsAdmin();
  const [changing, setChanging] = useState(false);
  const [connecting, setConnecting] = useState<UncapturedRootItem | null>(null);
  const [connected, setConnected] = useState<string | null>(null);
  const projects = useProjects();
  const settings = useQuery({
    queryKey: ['machine-settings', claim.machineId],
    enabled: own,
    queryFn: ({ signal }) => fetchJson<{ leaves: MachineLeafRow[] }>(`/api/machines/${encodeURIComponent(claim.machineId!)}/settings`, signal),
    ...live('still'),
  });
  const waiting = useWaitingOn(claim.machineId ?? '', own);
  const folders = settings.data?.leaves.find((row) => row.leaf === AUTO_JOIN_ROOTS_LEAF)?.effective;
  const listed = Array.isArray(folders) ? folders.filter((folder): folder is string => typeof folder === 'string') : null;
  const label = !own ? 'Its folders' : settings.isPending ? 'Reading its folders…' : settings.isError ? 'Its folders couldn’t be read'
    : listed === null ? 'Its folders aren’t reported' : listed.length === 0 ? 'No folder captured by itself' : `Repositories under ${listed.join(', ')}`;
  const note = !own ? 'The folders it captures, and the repositories that wait outside them, are for its member to see and change.'
    : listed === null ? (settings.isSuccess ? 'This machine hasn’t reported its folders yet. Change folders shows what its next session uses.' : 'Which folders it captures by itself is unknown until the server answers.')
    : listed.length === 0 ? 'Every repository on it waits here until it’s connected.'
    : `A repository in ${listed.length === 1 ? 'that folder' : 'those folders'} gets a project by itself.`;
  const waitingWords = !own ? '' : waiting.query.isError ? ' What waits on it couldn’t all be read.'
    : !waiting.complete ? (waiting.items.length === 0 ? ' Reading what waits on it…' : ` ${waiting.items.length} waiting so far; reading the rest…`)
    : waiting.items.length === 0 ? '' : ` ${waiting.items.length === 1 ? 'One repository is waiting.' : `${waiting.items.length} repositories are waiting.`}`;
  const targets = (projects.data?.projects ?? []).filter((project) => project.archivedAt == null).map((project) => ({ projectId: project.projectId, name: project.name }));
  return (
    <>
      <SettingRow
        setting="machine-folders"
        label={label}
        note={`${note}${waitingWords}`}
        status={connected ?? undefined}
        details={<>
          {settings.isError && <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />}
          {own && waiting.query.error != null && <ErrorState error={waiting.query.error} onRetry={() => void (waiting.query.isFetchNextPageError ? waiting.query.fetchNextPage() : waiting.query.refetch())} />}
          {waiting.items.length > 0 && (
            <ul className="mt-s2 flex flex-col gap-s3" aria-label="Waiting outside its folders">
              <WaitingItems waiting={waiting} now={Date.now()} admin={admin} onConnect={(picked) => { setConnected(null); setConnecting(picked); }} />
            </ul>
          )}
        </>}
        control={own ? <Button size="sm" onClick={() => setChanging(true)}>Change folders</Button> : <span />}
      />
      <ConnectDialog item={connecting} projects={targets} onClose={() => setConnecting(null)} onConnected={(item) => setConnected(connectedWords(item))} />
      <MachineSettingsDialog machine={changing && claim.machineId !== null ? { id: claim.machineId, name: claim.name } : null} onClose={() => setChanging(false)} />
    </>
  );
}
