/** Machines as the canonical claim summary names them. */
import { useMemo } from 'react';
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { olderThanServing } from '@goondocks/myco-shared/server-update-words';
import { useRunnerPages } from '../../hooks/use-fleet';
import { fetchEveryPage, fetchJson, type RunnerRow } from '../../lib/api';
import type { MachineRow, MachinesAnswer } from './wire';
import { live } from '../../lib/live';
import { unnamedMachine } from '../today/words';

/** What a worker says of where it runs. */

/** Where a machine stands in its server summary. */
export type MachineStanding = 'allowed' | 'stopped' | 'replayed' | 'expired';

export interface Machine {
  /** The claim's id. Never shown. */
  key: string;
  machineId: string | null;
  /** What the machine is called: the name its runtime took, else "A machine with no name", numbered when there are several. */
  name: string;
  /** Whether `name` is the machine's own, not a stand-in. */
  named: boolean;
  /** The member it belongs to. */
  memberId: string;
  standing: MachineStanding;
  /** The Myco release it last reported, or null while it has reported none. */
  release: string | null;
  /** Who stopped it, as a member id, when a member did. */
  stoppedBy: string | null;
  /** When it first signed in. */
  firstSeenAt: number;
  liveCredentialCount: number;
  canStop: boolean;
  stopReason: string | null;
  credentialCount: number;
  bytesWritten?: number;
  /** The agents it captured lately, newest first, by the agent each event named. */
  capturedAgents: string[];
  /** When it last captured anything, or null when it has not lately. */
  lastCaptureAt: number | null;
  /** The projects it captured for lately, newest first. */
  capturedProjects: string[];
  /** `building` while the server is still gathering machines' latest contact and capture, so an empty one means not yet known. */
  facts?: 'ready' | 'building';
}

/** A machine summary as the pages read it, named `standIn` when it reported no name of its own. */
export function toMachine(row: MachineRow, standIn: string): Machine {
  return {
    key: row.machineId, machineId: row.machineId,
    name: row.name ?? standIn,
    named: row.name !== null, memberId: row.member.id,
    release: row.release ?? null,
    standing: row.standing, stoppedBy: row.stoppedBy, firstSeenAt: row.firstSeenAt,
    liveCredentialCount: row.liveCredentialCount, credentialCount: row.credentialCount, bytesWritten: row.bytesWritten,
    canStop: row.canStop === true, stopReason: row.stopReason ?? null,
    capturedAgents: [...new Set((row.capture ?? []).map((entry) => entry.agent).filter((agent): agent is string => agent !== null))],
    lastCaptureAt: row.lastCaptureAt ?? null,
    capturedProjects: [...new Set((row.capture ?? []).map((entry) => entry.projectId))],
  };
}

/** The query key every machine summary read shares. */
export const MACHINE_LIST_KEY = ['machines'] as const;

/** The release a machine's own Myco counts with: what it last reported, while it may still write here. */
export const claimRelease = (claim: Pick<Machine, 'standing' | 'release'> | null): string | null => (claim?.standing === 'allowed' ? claim.release : null);
/** The runners that count: those that still take work. */
export const countedRunners = <Runner extends Pick<RunnerRow, 'state'>>(runners: readonly Runner[]): Runner[] => runners.filter((runner) => runner.state !== 'removed');

/** Runners by the machine they run on; one bound to none is a machine of its own. */
export function runnersByMachine<Runner extends Pick<RunnerRow, 'id' | 'machineId'>>(runners: readonly Runner[]): Map<string, Runner[]> {
  const byMachine = new Map<string, Runner[]>();
  for (const runner of runners) {
    const key = runner.machineId ?? `runner:${runner.id}`;
    const group = byMachine.get(key);
    if (group === undefined) byMachine.set(key, [runner]);
    else group.push(runner);
  }
  return byMachine;
}

/**
 * Every reported release that counts for a machine, which People, its own page and Health all judge it by. A connected
 * runner says what is installed there now, so what the machine's Myco said when it last captured no longer counts.
 */
export const reportedReleases = (claim: Pick<Machine, 'standing' | 'release'> | null, runners: readonly Pick<RunnerRow, 'state' | 'version' | 'connected'>[]): string[] => {
  const counted = countedRunners(runners);
  const told = counted.some((runner) => runner.connected && runner.version !== null) ? null : claimRelease(claim);
  return [told, ...counted.map((runner) => runner.version)].filter((reported): reported is string => reported !== null);
};

/** The release that puts a machine behind the server, `current` when none does, or `unknown` when it reported none that compares. */
export function releaseAge(reported: readonly string[], serving: string | undefined): { older: string } | 'current' | 'unknown' {
  const compared = serving === undefined ? [] : reported.map((release) => ({ release, older: olderThanServing(release, serving) }));
  const behind = compared.find(({ older }) => older === true);
  if (behind !== undefined) return { older: behind.release };
  return compared.some(({ older }) => older === false) ? 'current' : 'unknown';
}

/** How many of the machines that write here or run Myco's work are behind the server, and how many cannot be compared; null until every one is read. */
export function useMachineAges(serving: string) {
  const claims = useQuery({
    queryKey: [...MACHINE_LIST_KEY, 'every'],
    queryFn: ({ signal }) => fetchEveryPage<MachinesAnswer>('/api/machines', 'machines', signal),
    ...live({ follows: ['fleet'] }),
  });
  const { query: runnersRead, runners } = useRunnerPages({ all: true });
  const counts = useMemo(() => {
    if (claims.data === undefined || !runnersRead.isSuccess || runnersRead.hasNextPage) return null;
    const byMachine = runnersByMachine(countedRunners(runners));
    const releases = new Map([...byMachine].map(([key, group]) => [key, reportedReleases(null, group)]));
    for (const row of claims.data.machines) {
      if (row.standing === 'allowed') releases.set(row.machineId, reportedReleases({ standing: row.standing, release: row.release ?? null }, byMachine.get(row.machineId) ?? []));
    }
    const ages = [...releases.values()].map((reported) => releaseAge(reported, serving));
    return { older: ages.filter((age) => typeof age === 'object').length, unknown: ages.filter((age) => age === 'unknown').length };
  }, [claims.data, runners, runnersRead.isSuccess, runnersRead.hasNextPage, serving]);
  return {
    counts, error: claims.error ?? runnersRead.error,
    retry: () => { void claims.refetch(); void (runnersRead.isFetchNextPageError ? runnersRead.fetchNextPage() : runnersRead.refetch()); },
  };
}

/** Claims the viewer may see, one bounded server page at a time. */
export function useMachines(options: { enabled?: boolean } = {}) {
  const query = useInfiniteQuery({
    queryKey: MACHINE_LIST_KEY,
    initialPageParam: null as string | null,
    enabled: options.enabled ?? true,
    queryFn: ({ pageParam, signal }) => fetchJson<MachinesAnswer>(`/api/machines?limit=50${pageParam === null ? '' : `&cursor=${encodeURIComponent(pageParam)}`}`, signal),
    getNextPageParam: (last) => last.cursor ?? undefined,
    ...live({ follows: ['fleet', 'sessions'] }),
  });
  const rows = useMemo(() => [...new Map((query.data?.pages.flatMap((answer) => answer.machines) ?? []).map((row) => [row.machineId, row])).values()], [query.data]);
  const machines = useMemo(() => {
    const unnamed = rows.filter((row) => row.name === null);
    return rows.map((row): Machine => toMachine(row, unnamedMachine(unnamed.findIndex((item) => item.machineId === row.machineId), unnamed.length)));
  }, [rows]);
  return {
    machines, isPending: query.isPending, error: query.error, hasMore: query.hasNextPage,
    isFetchingMore: query.isFetchingNextPage,
    more: () => { void query.fetchNextPage({ cancelRefetch: false }); },
    retry: () => { void (query.isFetchNextPageError ? query.fetchNextPage({ cancelRefetch: false }) : query.refetch()); },
  };
}
