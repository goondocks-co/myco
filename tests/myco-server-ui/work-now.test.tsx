/**
 * Myco's work now on the dashboard: the three parts drawn from the server's answer by one component, and the one live
 * refresh every page shares — the heartbeat read by the clock while the tab is in view and never while it is hidden,
 * the reads that follow a mark re-read only when it moves or their answer goes stale by time, and fetch traffic
 * kept apart from a person's presence.
 */
import { afterEach, describe, expect, it } from 'bun:test';
import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider, focusManager, useQuery } from '@tanstack/react-query';
import { WorkNow } from '../../packages/myco-server/ui/src/features/now/WorkNow';
import type { WorkNowAnswer } from '../../packages/myco-server/ui/src/features/now/wire';
import { LiveRefresh } from '../../packages/myco-server/ui/src/hooks/use-live';
import { AUTOMATIC_HEADER, live, PRESENCE_MS, PRESENCE_PATH, RUNNING_TICK_MS, TICK_MS, watchPresence, MARKS, type Mark } from '../../packages/myco-server/ui/src/lib/live';
import { fetchJson } from '../../packages/myco-server/ui/src/lib/api';

const NOW = Date.now();
const MYCO = 'proj_6d79636f3a3e1c0b8a2f4e7d9c150a11';

const ANSWER: WorkNowAnswer = {
  observedAt: NOW, scope: 'project', unavailable: [], marks: { runs: 'r1', sessions: 's1', knowledge: 'k1', recovery: 'b1', fleet: 'f1' }, projects: { read: 1, total: 1, hasMore: false, cursor: null }, runningTotal: 1, runningHasMore: false,
  running: [{ runId: 'run_live', projectId: MYCO, task: 'curate-spores', what: 'Curate overlapping spores', machine: 'homelab-mini', runnerId: 'rn_mini', heardAt: NOW - 8_000,
    harness: 'claude-code', model: 'claude-sonnet-4-5', startedAt: NOW - 130_000, step: { words: 'Read a spore', at: NOW - 5_000 } }],
  waiting: [
    { key: 'learning', projectId: null, what: 'Learn from sessions', count: 3, why: 'Waiting for a runner that can sign in.', since: null, nextAt: null },
    { key: `curation:${MYCO}`, projectId: MYCO, what: 'Curation', count: null, why: 'Paused: 10 of 10 curation runs in the last 24 hours. The next starts as the earliest leaves that window.', since: null, nextAt: NOW + 2 * 3_600_000 },
  ],
  needsYou: [{ key: `curation-group:${MYCO}:k`, projectId: MYCO, retrying: true, what: 'A curation group failed twice', why: 'agent_line was 171 characters; the limit is 158.',
    at: NOW, runId: 'run_failed', retryAt: NOW + 3_600_000 }],
};

const originalFetch = globalThis.fetch;
const originalSetInterval = globalThis.setInterval;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; globalThis.setInterval = originalSetInterval; focusManager.setFocused(undefined); });

function wrap(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}><MemoryRouter>{children}</MemoryRouter></QueryClientProvider>;
}

describe('Myco’s work now', () => {
  it('counts what Myco tries again by itself apart from what is stuck', () => {
    const stuck = { ...ANSWER.needsYou[0]!, key: 'failed', what: 'Code map failed', retrying: false, retryAt: null };
    render(<WorkNow answer={{ ...ANSWER, needsYou: [...ANSWER.needsYou, stuck] }} pending={false} error={null} onRetry={() => {}} now={NOW} projectName={() => null} />, { wrapper: wrap(new QueryClient()) });
    expect([...document.querySelectorAll('[data-now-part="needsYou"]')].map((part) => part.querySelectorAll('[data-now-need]').length)).toEqual([1, 1]);
    expect(within(screen.getByLabelText('Stuck or failing').closest('[data-now-part]') as HTMLElement).getByText('Code map failed')).toBeTruthy();
  });

  it('says each part is empty, and names a part the server could not read without hiding the others', () => {
    render(<WorkNow answer={{ ...ANSWER, running: [], runningTotal: 0, needsYou: [], unavailable: ['needsYou'] }} pending={false} error={null} onRetry={() => {}} now={NOW} projectName={() => null} />, { wrapper: wrap(new QueryClient()) });
    expect(screen.getByText('Nothing is running right now.')).toBeTruthy();
    expect(within(document.querySelector('[data-now-part="needsYou"]') as HTMLElement).queryByText('Nothing is stuck or failing.')).toBeNull();
    expect(screen.getByText('Curation')).toBeTruthy();
  });
});

describe('the shared live refresh', () => {
  it('re-reads only the open reads that follow a mark that moved, whichever it is', async () => {
    globalThis.setInterval = ((handler: TimerHandler, ms?: number, ...args: unknown[]) =>
      originalSetInterval(handler, ms === TICK_MS || ms === RUNNING_TICK_MS ? 20 : ms, ...args)) as typeof setInterval;
    let beat = 0;
    const asked: Record<string, number> = {}, [still, ...moving] = MARKS;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'https://s').pathname;
      asked[path] = (asked[path] ?? 0) + 1;
      // Each beat moves one mark alone, and the first never moves.
      if (path === '/api/work/now') { beat += 1; return Response.json({ ...ANSWER, marks: Object.fromEntries(MARKS.map((mark, i) => [mark, i > 0 && beat > i ? 'later' : 'first'])) }); }
      return Response.json({});
    }) as unknown as typeof fetch;
    function Follower({ mark }: { mark: Mark }) {
      useQuery({ queryKey: [mark], queryFn: ({ signal }) => fetchJson(`/${mark}`, signal), ...live({ follows: [mark] }) });
      return null;
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    render(<><LiveRefresh projectId={MYCO} />{MARKS.map((mark) => <Follower key={mark} mark={mark} />)}</>, { wrapper: wrap(client) });
    await waitFor(() => expect(beat).toBeGreaterThanOrEqual(MARKS.length + 2));
    expect(MARKS.map((mark) => [mark, asked[`/${mark}`]])).toEqual([[still, 1], ...moving.map((mark) => [mark, 2] as const)]);
  });

  it('marks every read the dashboard makes as automatic, and reports a person only on their own use of the page', async () => {
    const headers: Array<Record<string, string>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => { headers.push({ ...(init?.headers as Record<string, string>) }); return Response.json({}); }) as unknown as typeof fetch;
    await fetchJson('/api/work/now');
    expect(headers[0]).toMatchObject({ [AUTOMATIC_HEADER]: '1' });

    let clock = NOW;
    let reports = 0;
    const stop = watchPresence(() => { reports += 1; }, window, () => clock);
    expect(reports).toBe(1);
    window.dispatchEvent(new Event('pointerdown'));
    expect(reports).toBe(1);
    clock += PRESENCE_MS;
    window.dispatchEvent(new Event('keydown'));
    expect(reports).toBe(2);
    clock += PRESENCE_MS * 10;
    expect(reports).toBe(2);
    stop();
    expect(PRESENCE_PATH).toBe('/api/presence');
  });
});
