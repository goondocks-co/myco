/**
 * ⌘K: search this project or every project. A page under a project starts on
 * that project and one that names none starts on everything; results group by
 * kind, lead with what they say, name their project across projects, and are
 * reached by the keyboard.
 */
import { afterEach, expect, it } from 'bun:test';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { SearchTrigger, useSearchShortcut } from '../../packages/myco-server/ui/src/design';
import { Search } from '../../packages/myco-server/ui/src/features/search/Search';
import { type SearchAcrossResult } from '../../packages/myco-server/ui/src/hooks/use-search';

const originalFetch = globalThis.fetch;
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; });
(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;

const NAMES: Record<string, string> = { one: 'Project one', two: 'Project two', proj_6d79636f3a3e1c0b: 'Myco' };
const hit = (overrides: Partial<SearchAcrossResult> = {}): SearchAcrossResult => ({ projectId: 'one', id: 'sp', type: 'spore', title: 'Use a bounded cache.', observation_type: 'decision', preview: 'Use a bounded cache.', score: 1, ...overrides });
const answer = (results: unknown[], pending = 0, unavailable = false) => Response.json({ hits: results, mode: 'fts', provider_unavailable: unavailable, coverage: { state: 'ready', pendingBlobs: pending, horizon: null }, partial: false, asOf: 0, nextCursor: null });
function Location() { return <output data-testid="location">{useLocation().pathname}{useLocation().search}</output>; }

/** The shell's wiring in small: a trigger, the shortcut, and the search keyed by the project it searches. */
function Harness({ project, scoped }: { project: string; scoped: boolean }) {
  const [open, setOpen] = useState(false);
  useSearchShortcut(() => setOpen((value) => !value));
  return (
    <>
      <SearchTrigger onOpen={() => setOpen(true)} />
      <Search key={`${project}/${scoped}`} open={open} onOpenChange={setOpen} project={{ projectId: project, name: NAMES[project]! }} scoped={scoped} projectName={(id) => NAMES[id] ?? null} />
    </>
  );
}

function mount(scoped = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (project: string) => <QueryClientProvider client={client}><MemoryRouter><Harness project={project} scoped={scoped} /><Location /></MemoryRouter></QueryClientProvider>;
  const rendered = render(tree('one'));
  return { ...rendered, client, project: (name: string) => rendered.rerender(tree(name)) };
}

it('never says nothing matches while older matches follow: Show more reads them', async () => {
  const asked: URL[] = [];
  globalThis.fetch = (async (path: string) => {
    const url = new URL(path, 'https://s');
    asked.push(url);
    if (url.searchParams.get('cursor') === 'older') return answer([hit({ id: 'sp9', preview: 'An older match.' })]);
    return Response.json({ hits: [], mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: 1 }, partial: true, asOf: 0, nextCursor: 'older' });
  }) as typeof fetch;
  mount();
  fireEvent.click(screen.getByRole('button', { name: /Search/ }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'cache' } });
  expect(await screen.findByText('None of the newest matches fit these filters; older ones follow.')).toBeTruthy();
  expect(screen.queryByText('No results match this search.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
  expect(await screen.findByText('An older match.')).toBeTruthy();
  expect(asked.at(-1)!.searchParams.get('cursor')).toBe('older');
});

it('searches every project on request, and each result opens in its own project', async () => {
  const asked: string[] = [];
  globalThis.fetch = (async (path: string) => {
    asked.push(new URL(path, 'https://s').pathname);
    return answer([hit({ projectId: 'two', type: 'plan', id: 'k1', title: 'One filter bar' }), hit({ projectId: 'proj_6d79636f3a3e1c0b', id: 'sp2', title: 'A fixed port races the fallback.', preview: 'A fixed port races the fallback.' })]);
  }) as typeof fetch;
  mount();
  fireEvent.click(screen.getByRole('button', { name: /Search/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Every project' }));
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search every project' }), { target: { value: 'form' } });
  expect((await screen.findByRole('link', { name: /One filter bar/ })).getAttribute('href')).toBe('/p/two/plans/k1');
  expect(screen.getByRole('link', { name: /fixed port/ }).getAttribute('href')).toBe('/p/proj_6d79636f3a3e1c0b/spores/sp2');
  expect(asked).toEqual(['/api/search']);
});

it('hides stale matches while typing and discards a pending search when the project changes', async () => {
  let finish: ((response: Response) => void) | undefined;
  const asked: string[] = [];
  globalThis.fetch = (async (path: string) => {
    asked.push(path);
    if (path.includes('q=second')) return new Promise<Response>((resolve) => { finish = resolve; });
    return answer([hit()]);
  }) as typeof fetch;
  const view = mount();
  fireEvent.click(screen.getByRole('button', { name: /Search/ }));
  const input = screen.getByRole('searchbox');
  fireEvent.change(input, { target: { value: 'first' } });
  await screen.findByRole('link', { name: /Use a bounded cache/ });
  fireEvent.change(input, { target: { value: 'second' } });
  expect(screen.queryByRole('link', { name: /Use a bounded cache/ })).toBeNull();
  await waitFor(() => expect(finish).toBeDefined());
  view.project('two');
  finish!(answer([hit({ preview: 'Private to one' })]));
  expect((await screen.findByRole('searchbox') as HTMLInputElement).value).toBe('');
  expect(screen.getByRole('dialog').textContent).toContain('Search Project two');
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.queryByText('Private to one')).toBeNull();
  expect(asked.every((path) => path.startsWith('/api/projects/one/'))).toBe(true);
});

it('shows a failed request as a failure and supports retry', async () => {
  let failed = true;
  globalThis.fetch = (async () => failed ? new Response(null, { status: 503 }) : answer([])) as typeof fetch;
  mount();
  fireEvent.click(screen.getByRole('button', { name: /Search/ }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'cache' } });
  await screen.findByRole('alert');
  expect(screen.queryByText('No results match this search.')).toBeNull();
  failed = false;
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('No results match this search.');
});
