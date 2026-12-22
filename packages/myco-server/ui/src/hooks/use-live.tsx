import { useEffect, useRef } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchJson, reportPresence } from '../lib/api';
import { followedMarks, heartbeat, MARKS, watchPresence, type Mark } from '../lib/live';
import { WORK_NOW_KEY } from '../lib/query-client';
import type { WorkNowAnswer } from '../features/now/wire';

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

/** The marks that moved from one answer to the next. */
export function movedMarks(before: WorkNowAnswer['marks'], after: WorkNowAnswer['marks']): Mark[] {
  return MARKS.filter((mark) => before[mark] !== after[mark]);
}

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
  // Another release serves this tab: whatever it holds was read from the one before. Heavy measures still wait for a person.
  useEffect(() => {
    if (release === undefined) return;
    const before = served.current;
    served.current = release;
    if (before !== undefined && before !== release) void client.invalidateQueries({ predicate: ({ queryKey, meta }) => queryKey[0] !== WORK_NOW_KEY && meta?.heavy !== true });
  }, [client, release]);
  return null;
}
