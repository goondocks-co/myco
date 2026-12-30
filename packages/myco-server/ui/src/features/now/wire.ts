/** `GET /api/work/now`: what Myco is doing now, as `packages/myco-server/src/read/work-now.ts` answers it. */
import type { Marks } from '@goondocks/myco-shared/live-marks';

export interface NowRunning {
  runId: string;
  projectId: string;
  task: string;
  what: string;
  machine: string | null;
  /** The runner holding it, by id, and when that runner last checked in; null for a run no runner holds. */
  runnerId: string | null;
  heardAt: number | null;
  harness: string | null;
  model: string | null;
  startedAt: number | null;
  step: { words: string; at: number } | null;
}

export interface NowWaiting {
  key: string;
  projectId: string | null;
  what: string;
  count: number | null;
  why: string;
  since: number | null;
  nextAt: number | null;
}

export interface NowNeed {
  /** Myco tries it again by itself, so nobody has to do anything yet. */
  retrying: boolean;
  key: string;
  projectId: string | null;
  what: string;
  why: string;
  at: number;
  runId: string | null;
  retryAt: number | null;
}

export type WorkNowSection = 'running' | 'waiting' | 'needsYou';

export interface WorkNowAnswer {
  observedAt: number;
  scope: 'project' | 'deployment';
  /** What the viewer reads with, as `/auth/me` says it; absent when the server could not read it. */
  viewerScope?: string;
  /** The release that answered; absent from a server that does not say. */
  release?: string;
  running: NowRunning[];
  waiting: NowWaiting[];
  needsYou: NowNeed[];
  marks: Marks;
  /** How many projects the answer read per-project work for, of how many it covers. */
  projects: { read: number; total: number; hasMore: boolean; cursor: { priority: number; activity: number; projectId: string } | null };
  runningTotal: number;
  runningHasMore: boolean;
  unavailable: WorkNowSection[];
}
