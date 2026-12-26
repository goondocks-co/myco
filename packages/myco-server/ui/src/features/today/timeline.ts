/**
 * Today's timeline: the day's sessions and Myco's work, merged newest first.
 *
 * A session sits at its start, a live one at the top. Each of Myco's runs sits
 * at the instant its outcome landed; a learning run carries the spores it wrote,
 * and a project's title or turn summary runs within an hour of each other fold into one item. The
 * lede's counts are read off the same entries the list renders, so the
 * sentence and the list can never disagree.
 */
import type { OutcomeKind, TodaySession, TodaySpore, WorkRun } from './wire';
import { isLive } from '../../lib/session-state';

/** How close together a project's title or turn summary runs must land to read as one item. */
export const WORK_FOLD_MS = 60 * 60_000;

export interface SessionEntry {
  type: 'session';
  key: string;
  /** Where it sits on the day: its start, or for one started earlier, when it was first active on the day. */
  at: number;
  /** When it started, as `sessionAt` reads it. */
  startedAt: number;
  projectId: string;
  /** Whether it reads as Live (`sessionState`): open, with recent activity. */
  live: boolean;
  /** Whether it started before the day began: it was still running on it. */
  earlier: boolean;
  /** Whether `at` falls on the day: false only for a session started earlier with nothing it sent dated on the day. */
  onDay: boolean;
  session: TodaySession;
}

export interface WorkEntry {
  type: 'work';
  key: string;
  at: number;
  projectId: string;
  kind: OutcomeKind;
  runs: WorkRun[];
  /** The spores these runs wrote, among those read. */
  spores: TodaySpore[];
  /** The sessions these runs titled, among the day's sessions. */
  titled: TodaySession[];
}

export type TimelineEntry = SessionEntry | WorkEntry;

/** When a session happened: its start where it has one, else when it first arrived. */
export function sessionAt(session: Pick<TodaySession, 'startedAt' | 'firstReceivedAt'>): number {
  return session.startedAt ?? session.firstReceivedAt;
}

/**
 * Whether a session was active in a window, as the server's activity window
 * reads it: started before the window ends, heard from since it began, and not
 * ended before it began.
 */
export function activeIn(session: Pick<TodaySession, 'startedAt' | 'firstReceivedAt' | 'lastReceivedAt' | 'endedAt'>, window: { start: number; end: number }): boolean {
  return sessionAt(session) < window.end && session.lastReceivedAt >= window.start && (session.endedAt === null || session.endedAt >= window.start);
}

export interface TimelineInput {
  sessions: readonly TodaySession[];
  runs: readonly WorkRun[];
  spores: readonly TodaySpore[];
  window: { start: number; end: number };
  now: number;
}

/** Whether the run left output: its canonical result records it, or it was cancelled after it had written some. */
export function hasRunOutput(run: Pick<WorkRun, 'result' | 'outcome'>): boolean {
  if (run.result === 'cancelled') return run.outcome.spores + run.outcome.sessions + run.outcome.maps > 0;
  return run.result === 'produced' || run.result === 'failed_with_output';
}

/** The day's entries, live sessions first, then newest first. */
export function buildTimeline({ sessions, runs, spores, window, now }: TimelineInput): TimelineEntry[] {
  const inWindow = (at: number) => at >= window.start && at < window.end;
  const sessionEntries: SessionEntry[] = sessions
    .filter((session) => activeIn(session, window))
    .map((session) => {
      const startedAt = sessionAt(session);
      const earlier = startedAt < window.start;
      const at = earlier ? session.activeFrom ?? startedAt : startedAt;
      return {
        type: 'session' as const,
        key: `session:${session.projectId}:${session.sessionId}`,
        at,
        startedAt,
        projectId: session.projectId,
        live: isLive(session, now),
        earlier,
        onDay: at >= window.start,
        session,
      };
    });

  const byAuthor = new Map<string, TodaySpore[]>();
  for (const spore of spores) {
    if (spore.author === null) continue;
    const key = `${spore.projectId}:${spore.author}`;
    byAuthor.set(key, [...(byAuthor.get(key) ?? []), spore]);
  }
  const sessionsById = new Map(sessions.map((session) => [`${session.projectId}:${session.sessionId}`, session]));

  const workEntries: WorkEntry[] = runs
    .filter((run): run is WorkRun & { at: number } => run.result !== 'unchanged' && run.at !== null && inWindow(run.at))
    .map((run) => ({
      type: 'work',
      key: `run:${run.projectId}:${run.id}`,
      at: run.at,
      projectId: run.projectId,
      kind: run.kind,
      runs: [run],
      spores: (byAuthor.get(`${run.projectId}:${run.id}`) ?? []).slice().sort((a, b) => a.createdAt - b.createdAt),
      titled: [],
    }));

  const ordered: TimelineEntry[] = [...sessionEntries, ...workEntries].sort((a, b) => {
    const liveA = a.type === 'session' && a.live;
    const liveB = b.type === 'session' && b.live;
    if (liveA !== liveB) return liveA ? -1 : 1;
    return b.at - a.at || a.key.localeCompare(b.key);
  });

  // Runs of the same kind, Project and ending (failed, cancelled or neither) fold into the newest of them.
  const merged: TimelineEntry[] = [];
  const ending = (e: WorkEntry) => { const { result } = e.runs[0]!; return result === 'failed' || result === 'cancelled' ? result : null; };
  for (const entry of ordered) {
    if (entry.type === 'work' && (entry.kind === 'title' || entry.kind === 'card')) {
      const group = merged.find((m): m is WorkEntry => m.type === 'work' && m.kind === entry.kind && m.projectId === entry.projectId
        && ending(m) === ending(entry) && m.runs[m.runs.length - 1]!.at! - entry.at <= WORK_FOLD_MS);
      if (group !== undefined) {
        group.runs.push(...entry.runs);
        continue;
      }
    }
    merged.push(entry.type === 'work' ? { ...entry, runs: [...entry.runs] } : entry);
  }
  for (const entry of merged) {
    if (entry.type !== 'work' || entry.kind !== 'title') continue;
    entry.titled = entry.runs
      .filter(hasRunOutput)
      .map((run) => (run.sessionId === null ? undefined : sessionsById.get(`${run.projectId}:${run.sessionId}`)))
      .filter((session): session is TodaySession => session !== undefined);
  }
  return merged;
}

/** The numbers the lede says, read off the entries the timeline renders. */
export interface LedeCounts {
  sessions: number;
  /** The Projects the day's sessions ran in, in the order they first appear. */
  sessionProjects: string[];
  /** The Projects an agent is working in right now: a live session that has had a prompt. */
  liveProjects: string[];
  /** Spores Myco's runs wrote: learning from sessions and from the code. */
  spores: number;
  sporeProjects: string[];
  /** Myco's items the timeline lists. */
  work: number;
}

export function ledeCounts(entries: readonly TimelineEntry[]): LedeCounts {
  const sessionProjects: string[] = [];
  const liveProjects: string[] = [];
  const sporeProjects: string[] = [];
  const add = (list: string[], id: string) => { if (!list.includes(id)) list.push(id); };
  let sessions = 0;
  let spores = 0;
  let work = 0;
  for (const entry of entries) {
    if (entry.type === 'session') {
      sessions += 1;
      add(sessionProjects, entry.projectId);
      if (entry.live && entry.session.promptCount > 0) add(liveProjects, entry.projectId);
      continue;
    }
    work += 1;
    if (entry.kind !== 'learn' && entry.kind !== 'seed') continue;
    const written = sporesWritten(entry);
    if (written === 0) continue;
    spores += written;
    add(sporeProjects, entry.projectId);
  }
  return { sessions, sessionProjects, liveProjects, spores, sporeProjects, work };
}

/** How many spores a work entry's runs wrote. */
export function sporesWritten(entry: WorkEntry): number {
  return entry.runs.reduce((sum, run) => sum + (hasRunOutput(run) ? run.outcome.spores : 0), 0);
}
