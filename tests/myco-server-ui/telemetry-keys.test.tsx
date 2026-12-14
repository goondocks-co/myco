import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it } from 'bun:test';
import { cleanup, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SessionFamilyTab } from '../../packages/myco-server/ui/src/features/sessions/Family';

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
it('lists launchers\' reports as reports, and names no lead from them', async () => {
  const session = { sessionId: 'worker', label: 'Worker', title: 'Worker', agent: null, startedAt: null, endedAt: null, lastActiveAt: Date.now() };
  globalThis.fetch = (async (input) => String(input).endsWith('/invocations')
    ? Response.json({ rows: [{ keyId: 'k1', traceId: 't1', spanId: 's1', keyLabel: 'First key', serviceName: 'claimed service', agentName: 'Reviewer', startAt: Date.now() - 1000, endAt: Date.now() }], nextCursor: null })
    : Response.json({ session, startedBy: null, continues: null, chain: [], chainEnd: 'root', chainEndRelation: null, of: 'worker', children: [], cursor: null, threads: { rows: [], more: false } })) as typeof fetch;
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <SessionFamilyTab projectId="proj_1" sessionId="worker" now={Date.now()} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
  const reports = await screen.findByRole('region', { name: 'Reports from launchers' });
  expect((await screen.findByRole('region', { name: 'Session invocations' })).textContent).toContain('First key · claimed service · Reviewer');
  expect(reports.textContent).toContain('A report names no session and links nothing.');
  expect(await screen.findByText('No session started this one, and none followed it.')).toBeTruthy();
  expect(screen.queryByText(/Started by/)).toBeNull();
});
