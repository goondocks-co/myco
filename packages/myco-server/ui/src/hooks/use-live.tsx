import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient, type InvalidateOptions, type QueryClient } from '@tanstack/react-query';
import { fetchJson, reportPresence } from '../lib/api';
import { followedMarks, heartbeat, MARKS, watchPresence, type Mark } from '../lib/live';
import { WORK_NOW_KEY } from '../lib/query-client';
import type { WorkNowAnswer } from '../features/now/wire';
import { useServerUpdating } from './use-server-updating';

export type { WorkNowAnswer } from '../features/now/wire';

/** `/api/work/now` over one project, or every project for null. */
export function workNowPath(projectId: string | null): string {
  return projectId === null ? '/api/work/now' : `/api/work/now?${new URLSearchParams({ project: projectId })}`;
}

/** Whether anything in an answer is running now. */
export const somethingRuns = (answer: WorkNowAnswer | undefined): boolean => (answer?.running.length ?? 0) > 0;

/**
 * Myco's work now, over one project or every project: the dashboard's heartbeat. The page's panel and the live
 * refresh read the same query, so showing it costs no second read.
 */
export function useWorkNow(projectId: string | null, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: [WORK_NOW_KEY, projectId ?? 'all'],
    queryFn: ({ signal }) => fetchJson<WorkNowAnswer>(workNowPath(projectId), signal),
    enabled: options.enabled ?? true,
    ...heartbeat<WorkNowAnswer>(somethingRuns),
  });
}

/** Asks again for Myco's work now and every list of runs, for an action that changed the queue: the heartbeat's own tick is too late to show it. */
export const queueChanged = (client: QueryClient): Promise<unknown> =>
  Promise.all([[WORK_NOW_KEY], ['work'], ['runs']].map((queryKey) => client.invalidateQueries({ queryKey })));

/** The marks that moved from one answer to the next. */
export function movedMarks(before: WorkNowAnswer['marks'], after: WorkNowAnswer['marks']): Mark[] {
  return MARKS.filter((mark) => before[mark] !== after[mark]);
}

/** Reads every open query again but the heartbeat, which keeps its own time, and the heavy measures, which wait for a person. */
const readEverything = (client: QueryClient, options?: InvalidateOptions) =>
  client.invalidateQueries({ predicate: ({ queryKey, meta }) => queryKey[0] !== WORK_NOW_KEY && meta?.heavy !== true }, options);

/**
 * The dashboard's live refresh: reads the heartbeat for the page's scope every tick, and when a mark moves re-reads
 * only the open queries that follow it. Mounted once, in the shell, for a signed-in member, with the project the
 * viewer's own list confirms (never an id only the path names) and held until that list answers.
 */
export function LiveRefresh({ projectId, enabled = true }: { projectId: string | null; enabled?: boolean }) {
  const client = useQueryClient();
  const now = useWorkNow(projectId, { enabled });
  const seen = useRef<{ scope: string | null; marks: WorkNowAnswer['marks'] } | null>(null);
  const marks = now.data?.marks;
  const release = now.data?.release;
  const served = useRef<string | undefined>(undefined);
  useEffect(() => watchPresence(reportPresence), []);
  useEffect(() => {
    if (marks === undefined) return;
    const before = seen.current;
    seen.current = { scope: projectId, marks };
    if (before === null || before.scope !== projectId) return;
    const moved = movedMarks(before.marks, marks);
    if (moved.length === 0) return;
    void client.invalidateQueries({ predicate: (query) => followedMarks(query).some((mark) => moved.includes(mark)) });
  }, [client, projectId, marks?.runs, marks?.sessions, marks?.knowledge, marks?.recovery, marks?.fleet, marks?.attention, marks?.updates]);
  // Another release serves this tab, or an update let the server go: what it holds may be from before.
  const updating = useServerUpdating() !== null;
  const held = useRef(false);
  useEffect(() => {
    const before = served.current;
    served.current = release ?? before;
    if (before !== undefined && before !== served.current) void readEverything(client);
  }, [client, release]);
  useEffect(() => {
    // The reads that waited are asking again already.
    if (held.current && !updating) void readEverything(client, { cancelRefetch: false });
    held.current = updating;
  }, [client, updating]);
  return null;
}
