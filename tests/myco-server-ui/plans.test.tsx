/**
 * Knowledge's plans: the board by status across every project and within one,
 * each column with its count, searching it through the plans list, paging a
 * column, a plan's own page read by its key with its tags, the session that
 * wrote it and an admin's status control, and the old addresses of a plan.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { planPagePath } from '../../packages/myco-server/ui/src/hooks/use-knowledge';

const HOUR = 3_600_000;
/** Tuesday, September 29 2026, 16:00 local. */
const NOW = new Date(2026, 8, 29, 16, 0, 0).getTime();

const ADMIN = { sub: '1', login: 'ada', member: { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin' as const } };
const MYCO = 'proj_6d79636f3a3e1c0b';
const LEDGER = 'proj_1ed9e40c5b6a7f8e';
const PROJECTS = { projects: [
  { projectId: MYCO, name: 'Myco', createdAt: 0, sessionCount: 3, lastActivityAt: NOW },
  { projectId: LEDGER, name: 'Ledger service', createdAt: 0, sessionCount: 1, lastActivityAt: NOW - HOUR },
] };
const MEMBERS = { members: [
  { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 },
] };
const KEY = '11111111-2222-4333-8444-555555555555';

/** A plan as the lists answer it: metadata, a preview and progress, never the body. */
const plan = (over: Record<string, unknown> = {}) => ({
  projectId: MYCO, planKey: KEY, sessionId: 's1', promptId: 'p1', title: 'Myco’s work as outcomes', status: 'in_progress',
  originPath: 'docs/plans/work-outcomes.md', preview: '# Myco’s work as outcomes - [x] Group runs by task - [ ] Fold index upkeep into one line',
  progress: '1/2', updatedBy: null, createdAt: NOW - 3 * HOUR, updatedAt: NOW - HOUR, tags: ['ui'], ...over,
});
/** The same plan as its own read answers it, with its body. */
const planDetail = (over: Record<string, unknown> = {}) => plan({
  content: '# Myco’s work as outcomes\n\n- [x] Group runs by task\n- [ ] Fold index upkeep into one line', blobKey: null, objectKey: null, ...over,
});

const originalFetch = globalThis.fetch;
(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
beforeEach(() => { setSystemTime(new Date(NOW)); });
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; setSystemTime(); window.localStorage.clear(); window.sessionStorage.clear(); });

type Routes = Record<string, (init?: RequestInit) => Response | Promise<Response>>;
interface Sent { method: string; path: string; body: unknown }

function server(routes: Routes): { requested: string[]; sent: Sent[] } {
  const requested: string[] = [];
  const sent: Sent[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    requested.push(url.pathname + url.search);
    if ((init?.method ?? 'GET') !== 'GET') sent.push({ method: init!.method!, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return routes[url.pathname + url.search]?.(init) ?? routes[url.pathname]?.(init) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return { requested, sent };
}

const base = (extra: Routes = {}, me: unknown = ADMIN): Routes => ({
  '/auth/me': () => Response.json(dashboardMe(me)),
  '/api/projects': () => Response.json(PROJECTS),
  '/api/members': () => Response.json(MEMBERS),
  ...extra,
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}{location.search}</div>;
}

function mount(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /><LocationProbe /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

const location = () => screen.getByTestId('location').textContent;

describe('a plan’s page', () => {
  const onePlan = (over: Record<string, unknown> = {}) => Response.json({ plan: planDetail(over), projectId: MYCO });
  const PLAN = `/api/projects/${MYCO}/plans/${KEY}`;
  const sessionAnswer = () => Response.json({
    session: { projectId: MYCO, sessionId: 's1', agent: 'claude-code', title: 'Work outcomes counted per task', label: 's1', summary: null, startedAt: NOW - 4 * HOUR, firstReceivedAt: NOW - 4 * HOUR, lastReceivedAt: NOW - 3 * HOUR, endedAt: NOW - 3 * HOUR, memberId: null, memberLabel: null, runtimeLabel: null, branch: null, originPath: null, startedBy: null, continues: null, parentReason: null, endedBy: null, endedByLabel: null },
    untitled: null, counts: { prompts: 3, toolCalls: 0, responses: 3, plans: 1, attachments: 0 }, release: null, outcome: { runs: [], spores: { total: 0, items: [] } }, projectId: MYCO,
  });

  it('lets an admin pick a status and save it through the session’s route, then shows the saved status', async () => {
    let status = 'in_progress';
    const { sent } = server(base({
      [PLAN]: () => onePlan({ status }),
      [`/api/projects/${MYCO}/sessions/s1`]: sessionAnswer,
      [`/api/projects/${MYCO}/sessions/s1/plans/${KEY}/status`]: () => { status = 'completed'; return Response.json({ plan: planDetail({ status }) }); },
    }));
    mount(planPagePath(MYCO, { planKey: KEY }));
    fireEvent.click(await screen.findByRole('combobox', { name: /^Plan\ status(?::|$)/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Done' }));
    // Picking writes nothing; the save does.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(sent).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Save status' }));
    await waitFor(() => expect(sent).toEqual([{ method: 'POST', path: `/api/projects/${MYCO}/sessions/s1/plans/${KEY}/status`, body: { status: 'completed' } }]));
    await waitFor(() => expect(document.querySelector('[data-plan-status]')!.textContent).toBe('Done'));
    expect(screen.queryByRole('button', { name: 'Save status' })).toBeNull();
  });

  it('puts a picked status back on Cancel, writing nothing', async () => {
    const { sent } = server(base({
      [PLAN]: () => onePlan(),
      [`/api/projects/${MYCO}/sessions/s1`]: sessionAnswer,
    }));
    mount(planPagePath(MYCO, { planKey: KEY }));
    fireEvent.click(await screen.findByRole('combobox', { name: /^Plan\ status(?::|$)/ }));
    fireEvent.click(await screen.findByRole('option', { name: 'Abandoned' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('combobox', { name: /^Plan\ status(?::|$)/ }).textContent).toBe('In progress');
    expect(sent).toEqual([]);
  });
});
