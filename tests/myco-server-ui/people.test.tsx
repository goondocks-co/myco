/**
 * Settings › People and machines and each machine's page: machines named
 * without ids, Myco's own account kept out of the people and named "Myco", and
 * a member's own machines with no admin route asked for a member.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, describe, expect, it } from 'bun:test';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import type { CredentialRow } from '../../packages/myco-server/ui/src/features/admin/wire';
import { machineRows } from './machine-fixtures';

(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

const ADA = 'mem_q3Vb8xRk2LmT7wYz';
const LIN = 'mem_Hn5-pC0dJfA9sE_u';
const ROE = 'mem_Zk2vW9qLp4Ty7NbR';
const PROJECT = 'proj_6d79636f3a3e1c0b8a2f4e7d9c150a11';
const SESSION = '2f1c9a4e-7b3d-4c8a-9e61-0d5f3a2b7c19';
const NOW_MS = Date.now();
const DAY = 86_400_000;

const member = (id: string, label: string, over: Record<string, unknown> = {}) => ({
  id, label, role: 'member', linked: true, createdAt: NOW_MS - 30 * DAY, revokedAt: null, revokedBy: null, liveCredentials: 1, ...over,
});
const MEMBERS = { members: [
  member(ADA, 'Ada', { role: 'admin' }),
  // Joined without naming themselves: the label is the id, as join records it.
  member(LIN, LIN),
  member('mem_harness', 'harness', { role: 'admin' }),
  member(ROE, 'Roe', { revokedAt: NOW_MS - 2 * DAY, revokedBy: 'mem_harness' }),
] };

const credential = (over: Partial<CredentialRow> = {}): CredentialRow => ({
  id: 'mt_Xr4pQ9sLw2Ze8KbN', memberId: ADA, machineId: 'ada_5a2d54af', runtimeLabel: 'Ada’s MacBook', expiresAt: NOW_MS + DAY, revokedAt: null, revokedBy: null,
  bytesWritten: 2_097_152, lineageRoot: 'mt_Xr4pQ9sLw2Ze8KbN', lineageStartedAt: NOW_MS - DAY, firstUsedAt: null, live: true, purpose: 'person', ...over,
});

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });

function server(routes: Record<string, (init?: RequestInit, url?: URL) => Response>): string[] {
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    asked.push(`${init?.method ?? 'GET'} ${url.pathname}`);
    return routes[url.pathname]?.(init, url) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return asked;
}

function mount(path: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
}

const me = (id: string, label: string, role: 'admin' | 'member') => ({ sub: '1', login: 'someone', member: { id, label, role } });

function deployment(viewer: ReturnType<typeof me>, credentials: CredentialRow[], extra: Record<string, (init?: RequestInit, url?: URL) => Response> = {}) {
  const visible = (rows: CredentialRow[]) => machineRows(rows.filter((c) => viewer.member.role === 'admin' || c.memberId === viewer.member.id));
  const machineAnswer = (rows: CredentialRow[]) => ({ machines: visible(rows), cursor: null });
  const shown = new Set(visible(credentials).map((row) => row.machineId));
  const one = Object.fromEntries(machineRows(credentials).map((row) => [`/api/machines/${row.machineId}`, () => Response.json({ machine: shown.has(row.machineId) ? row : null, contactFacts: 'ready' })]));
  return server({
    '/api/runners': () => Response.json({ observedAt: NOW_MS, runners: [], queue: { observedAt: NOW_MS, count: 0, oldestAt: null, reasons: [], nativeNeedsRunner: false }, cursor: null }),
    '/api/runners/removed': () => Response.json({ runners: [], cursor: null }),
    '/api/uncaptured': () => Response.json({ items: [], groups: [], remoteless: [], waiting: { repositories: 0, losing: 0 }, cursor: null }),
    ...one,
    '/auth/me': () => Response.json(dashboardMe(viewer)),
    '/api/projects': () => Response.json({ projects: [{ projectId: PROJECT, name: 'Myco', createdAt: 0, sessionCount: 1, lastActivityAt: NOW_MS, archivedAt: null, archivedBy: null }] }),
    '/api/members': () => Response.json(MEMBERS),
    '/api/placement': () => Response.json({ phase: 'fresh' }),
    '/api/enrollment': () => Response.json({ invitations: [{ id: 'en_Pq8sT3vW', memberId: LIN, createdBy: 'mem_harness', createdAt: NOW_MS, expiresAt: NOW_MS + 3_600_000, role: 'member', projectId: null }] }),
    '/api/status': () => Response.json({ schema: { expected: 1, found: 1, matches: true }, target: 'bun', capabilities: [], projects: [], workers: { available: true, workersBusy: 0, runsQueued: 0, recentWithinMs: 90_000, fleet: [] } }),
    '/api/credentials': (_init, url) => Response.json({ rows: url?.searchParams.get('purpose') === 'run' ? [] : credentials.filter((c) => viewer.member.role === 'admin' || c.memberId === viewer.member.id), cursor: null }),
    '/api/machines': () => Response.json(machineAnswer(credentials)),
    ...extra,
  });
}
const machinePage = (machineId: string) => `/settings/people/machines/${machineId}`;

describe('People and machines', () => {

  it('keeps the first machine activity page with an error and retry when the next page fails', async () => {
    let failNext = true;
    deployment(me(ADA, 'Ada', 'admin'), [credential()], {
      '/api/machines/ada_5a2d54af/activity': (_init, url) => url?.searchParams.has('cursor')
        ? failNext ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json({ rows: [
          { eventId: 'ev_2', projectId: PROJECT, sessionId: SESSION, kind: 'response', createdAt: NOW_MS - 2, receivedAt: NOW_MS - 2 },
        ], cursor: null })
        : Response.json({ rows: [{ eventId: 'ev_1', projectId: PROJECT, sessionId: SESSION, kind: 'prompt', createdAt: NOW_MS - 1, receivedAt: NOW_MS - 1 }], cursor: '2:next' }),
    });
    mount(machinePage('ada_5a2d54af'));
    fireEvent.click(await screen.findByRole('button', { name: 'What it sent' }));
    const dialog = await screen.findByRole('dialog', { name: 'What Ada’s MacBook wrote' });
    await within(dialog).findByText('Prompt');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Show more' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Couldn’t refresh it.');
    expect(within(dialog).getByText('Prompt')).toBeTruthy();
    failNext = false;
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retry' }));
    await within(dialog).findByText('Reply');
  });
});

describe('Renaming a machine', () => {
  const LINS = credential({ id: 'mt_Lq2wE4rT6yU8iO0p', lineageRoot: 'mt_Lq2wE4rT6yU8iO0p', memberId: LIN, machineId: 'lin_77aa00bb', runtimeLabel: 'Lin’s build box' });

  /** A Deployment whose rename route answers `answer`, renaming the machine on the reads that follow when it is 200. */
  function renaming(viewer: ReturnType<typeof me>, answer: (body: unknown) => Response) {
    let rows = [credential(), LINS];
    const sent: unknown[] = [];
    const asked = deployment(viewer, [], {
      '/api/machines': () => Response.json({ machines: machineRows(rows.filter((c) => viewer.member.role === 'admin' || c.memberId === viewer.member.id)), cursor: null }),
      '/api/machines/lin_77aa00bb': (init) => {
        if (init?.method !== 'PATCH') return Response.json({ machine: machineRows(rows).find((row) => row.machineId === 'lin_77aa00bb'), contactFacts: 'ready' });
        const body = JSON.parse(String(init?.body));
        sent.push({ method: init?.method, body });
        const response = answer(body);
        if (response.status === 200) rows = rows.map((c) => (c.machineId === 'lin_77aa00bb' ? { ...c, runtimeLabel: body.label } : c));
        return response;
      },
    });
    return { asked, sent };
  }

  async function openRename(owner: string) {
    mount(machinePage('lin_77aa00bb'));
    fireEvent.keyDown(await screen.findByRole('button', { name: `More for ${owner}` }), { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Rename' }));
    return screen.findByRole('dialog', { name: `Rename ${owner}` });
  }

  it('renames another member\'s machine for an admin, then reads the machines and their capture again', async () => {
    const { asked, sent } = renaming(me(ADA, 'Ada', 'admin'), (body) => Response.json({ machineId: 'lin_77aa00bb', name: (body as { label: string }).label }));
    const dialog = await openRename('Lin’s build box');
    const field = within(dialog).getByRole('textbox', { name: 'Machine name' }) as HTMLInputElement;
    expect(field.value).toBe('Lin’s build box');
    expect((within(dialog).getByRole('button', { name: 'Rename machine' }) as HTMLButtonElement).disabled).toBe(true);
    const before = asked.length;
    fireEvent.change(field, { target: { value: '  build-02  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rename machine' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(sent).toEqual([{ method: 'PATCH', body: { label: 'build-02' } }]);
    expect(await screen.findByRole('heading', { level: 1, name: 'build-02' })).toBeTruthy();
    expect(asked.slice(before)).toEqual(expect.arrayContaining(['GET /api/machines/lin_77aa00bb', 'GET /api/status']));
    // The shell asks once what waits on the viewer's own machines; another's page asks nothing more.
    expect(asked.filter((line) => line === 'GET /api/uncaptured')).toHaveLength(1);
  });
});
