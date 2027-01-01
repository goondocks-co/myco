/**
 * Knowledge's spores: the stream across every project and within one, its
 * filter bar and facets, paging, the old addresses, and a spore's article with
 * where it came from and how it changed.
 *
 * The clock is held at a fixed afternoon so every instant below sits on the day
 * it names, whatever the machine's own time.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { rawIdsIn } from '../helpers/raw-ids';
import { dateTimeWords } from '@goondocks/myco-shared/time-words';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Tuesday, September 29 2026, 16:00 local. */
const NOW = new Date(2026, 8, 29, 16, 0, 0).getTime();

const ADMIN = { sub: '1', login: 'ada', member: { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin' as const } };
const PROJECTS = { projects: [
  { projectId: 'proj_6d79636f3a3e1c0b', name: 'Myco', createdAt: 0, sessionCount: 3, lastActivityAt: NOW },
  { projectId: 'proj_a71a5c0e2b9d4f8e', name: 'Atlas web', createdAt: 0, sessionCount: 1, lastActivityAt: NOW - HOUR },
] };
const MYCO = 'proj_6d79636f3a3e1c0b';
const ATLAS = 'proj_a71a5c0e2b9d4f8e';
const MEMBERS = { members: [
  { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 },
  { id: 'mem_harness', label: 'harness', role: 'admin', linked: false, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 0 },
] };

const spore = (over: Record<string, unknown> = {}) => ({
  projectId: MYCO, id: 'gotcha-1a2b3c4d', agentId: 'agent_1', sessionId: 's1', observationType: 'gotcha', status: 'active',
  content: 'The cache lies after a rebase.\n\nClear it on checkout.', context: null, importance: 8, filePath: 'src/cache.ts', tags: null,
  contentHash: null, properties: null, author: 'run_4f1c9a2e7b', authorKind: 'run', provenanceKind: null, provenanceRef: null,
  agentLine: 'The cache lies after a rebase; clear it on checkout.', createdAt: NOW - HOUR, updatedAt: null, embedded: 0, ...over,
});
const FACETS = { type: { gotcha: 3, decision: 2, bug_fix: 1 }, project: { [MYCO]: 4, [ATLAS]: 2 } };
const stream = (spores: unknown[], total = spores.length, facets: unknown = FACETS, cursor: string | null = null) => Response.json({ spores, cursor, hasMore: cursor !== null, total, maxPage: 200, ...(facets === null ? {} : { facets }) });

const ROWS = [
  spore(),
  // Written today by curation from two spores observed months ago: listed under today, labelled with its observation.
  spore({ id: 'decision-2b3c4d5e', projectId: ATLAS, observationType: 'decision', agentLine: 'Validation messages name the field and the fix.', createdAt: NOW - 2 * HOUR, observedAt: NOW - 90 * DAY, sources: 2 }),
  // Saved without its one line: headlined by its type and day, with the start of what it says beneath.
  spore({ id: 'bug_fix-3c4d5e6f', observationType: 'bug_fix', agentLine: null, content: '# Port race\n\nBind port 0.', createdAt: NOW - DAY - HOUR }),
];

const originalFetch = globalThis.fetch;
(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
beforeEach(() => { setSystemTime(new Date(NOW)); });
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; setSystemTime(); window.localStorage.clear(); window.sessionStorage.clear(); });

type Routes = Record<string, () => Response | Promise<Response>>;

/** Answers a path with its query first, then the path alone; anything else is 404. Records every request. */
function server(routes: Routes): { requested: string[] } {
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    requested.push(url.pathname + url.search);
    return routes[url.pathname + url.search]?.() ?? routes[url.pathname]?.() ?? (url.pathname.endsWith('/curation')?Response.json({curation:null}):new Response(null, { status: 404 }));
  }) as typeof fetch;
  return { requested };
}

const base = (extra: Routes = {}): Routes => ({
  '/auth/me': () => Response.json(dashboardMe(ADMIN)),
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
  return client;
}

const location = () => screen.getByTestId('location').textContent;
const originalMatchMedia = window.matchMedia;
afterEach(() => { window.matchMedia = originalMatchMedia; });

/** Visible text carrying a raw id, outside the facts panel and the test's own location probe. */
const rawIdsInPage = (): string[] => rawIdsIn(document.body, ['[data-testid="location"]']);

const cards = () => [...document.querySelectorAll<HTMLElement>('[data-spore-stream] li[data-spore]')];

describe('the spore stream', () => {
  it('reads the next page by the cursor the last one answered, asks for that page again when it fails, and lists a repeated spore once', async () => {
    const [first, second, third] = ROWS;
    let failing = true;
    const { requested } = server(base({
      '/api/spores?status=active&limit=25': () => stream([first, second], 3, FACETS, 'c1'),
      '/api/spores?status=active&limit=25&cursor=c1': () => failing ? new Response(null, { status: 500 }) : stream([second, third], 3, null),
    }));
    mount('/knowledge');
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    const retry = await screen.findByRole('button', { name: 'Retry' });
    failing = false;
    requested.length = 0;
    fireEvent.click(retry);
    await waitFor(() => expect(cards()).toHaveLength(3));
    expect(requested.filter((path) => path.startsWith('/api/spores'))).toEqual(['/api/spores?status=active&limit=25&cursor=c1']);
  });

  it('never says no spores match while older ones follow a page the filters emptied: Show more reads them', async () => {
    const hit = (id: string, title: string) => ({ id, type: 'spore', title, preview: '', score: 1, created_at: NOW - MINUTE, projectId: MYCO });
    const answer = (results: unknown[], cursor: string | null) => Response.json({ hits: results, mode: 'fts', provider_unavailable: false, coverage: { state: 'ready', pendingBlobs: 0, horizon: null }, partial: true, asOf: 0, nextCursor: cursor });
    const FIRST = '/api/search?q=port&type=spore&limit=20&status=active';
    server(base({
      '/api/spores?status=active&limit=25': () => stream(ROWS),
      [FIRST]: () => answer([], 'c1'),
      [`${FIRST}&cursor=c1`]: () => answer([hit('gotcha-3', 'An older port match')], null),
    }));
    mount('/knowledge?q=port');
    expect(await screen.findByText('None of the newest spores fit these filters; older ones follow.')).toBeTruthy();
    expect(screen.queryByText('No spores match “port”.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    expect(await screen.findByText('An older port match')).toBeTruthy();
  });
});

describe('a spore’s article', () => {
  const article = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => Response.json({
    spore: { ...spore({ status: 'superseded', context: 'Seen on **both** targets.', tags: '["cache","git"]', ...over }), sourceCreatedAt: NOW - 90 * MINUTE },
    supersededBy: ['gotcha-7a8b9c0d'], supersedes: ['gotcha-0a1b2c3d'], resolution: null, authorTask: 'Learn from sessions', ...extra,
  });
  const sessionBody = {
    session: { projectId: MYCO, sessionId: 's1', agent: 'codex', title: 'Flaky test port collision fixed', label: 's1', summary: null, startedAt: NOW - 2 * HOUR, firstReceivedAt: NOW - 2 * HOUR, lastReceivedAt: NOW - HOUR, endedAt: NOW - HOUR, memberId: null, memberLabel: null, runtimeLabel: null, branch: null, originPath: null, startedBy: null, continues: null, parentReason: null, endedBy: null, endedByLabel: null },
    untitled: null, counts: { prompts: 2, toolCalls: 0, responses: 2, plans: 0, attachments: 0 }, release: null, outcome: { runs: [], spores: { total: 0, items: [] } }, projectId: MYCO,
  };
  const sessionAnswer = Response.json(sessionBody);
  const neighbour = (id: string, line: string) => () => Response.json({ spore: { ...spore({ id, agentLine: line }), sourceCreatedAt: null }, supersededBy: [], supersedes: [], resolution: null, authorTask: null });

  it('lets an admin retire a current spore only with a reason, then restore it, and names who did each to every member by the name the members list gives', async () => {
    const path = `/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`;
    const mine = { author: ADMIN.member.id, authorKind: 'member' };
    const by = { ...mine, newSporeId: null, createdAt: NOW - MINUTE };
    const states = {
      active: () => article({ ...mine, status: 'active', revision: 0 }, { supersededBy: [], supersedes: [], resolution: null }),
      retired: () => article({ ...mine, status: 'obsolete', revision: 1 }, { supersededBy: [], supersedes: [], resolution: { ...by, action: 'obsolete', reason: 'The cache was removed' } }),
      restored: () => article({ ...mine, status: 'active', revision: 2 }, { supersededBy: [], supersedes: [], resolution: { ...by, action: 'restore', reason: null } }),
    };
    let state: keyof typeof states = 'active';
    let answerPost = () => {};
    const posted = new Promise<void>((resolve) => { answerPost = resolve; });
    const sent: Array<[string, unknown]> = [];
    // The server names a member who joined with only their id by the GitHub login they sign in with.
    const named = { members: MEMBERS.members.map((m) => m.id === ADMIN.member.id ? { ...m, label: 'ada' } : m) };
    const routes = base({ [`/api/projects/${MYCO}/sessions/s1`]: () => sessionAnswer, '/api/members': () => Response.json(named) });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'https://s');
      if (init?.method === 'POST') {
        sent.push([url.pathname, JSON.parse(String(init.body))]);
        await posted;
        state = url.pathname.endsWith('/retire') ? 'retired' : 'restored';
      }
      if (url.pathname === path || url.pathname.startsWith(`${path}/`)) return states[state]();
      return routes[url.pathname]?.() ?? new Response(null, { status: 404 });
    }) as typeof fetch;
    mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);

    fireEvent.click(await screen.findByRole('button', { name: 'Retire' }));
    const retiring = await screen.findByRole('dialog');
    const confirm = within(retiring).getByRole('button', { name: 'Retire spore' });
    const reason = within(retiring).getByLabelText('Why it no longer holds');
    for (const text of ['', '   ']) {
      fireEvent.change(reason, { target: { value: text } });
      fireEvent.click(confirm);
      expect((confirm as HTMLButtonElement).disabled).toBe(true);
    }
    expect(sent).toEqual([]);
    fireEvent.change(reason, { target: { value: 'The cache was removed' } });
    fireEvent.click(confirm);
    // What was confirmed can't be edited while it is being saved.
    await waitFor(() => expect(reason.matches(':disabled')).toBe(true));
    answerPost();
    await waitFor(() => expect(document.querySelector('[data-spore-status]')?.textContent).toBe('Retired'));
    expect(sent).toEqual([[`${path}/retire`, { reason: 'The cache was removed', revision: 0 }]]);
    const note = document.querySelector('[data-spore-retired]')!;
    expect(note.textContent).toContain(`Retired by ada, ${dateTimeWords(NOW - MINUTE, NOW)}.`);
    expect(document.querySelector('[data-spore-author]')?.textContent).toBe('Saved by ada.');
    expect(note.textContent).toContain('Why: The cache was removed');

    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Restore spore' }));
    await waitFor(() => expect(document.querySelector('[data-spore-status]')).toBeNull());
    expect(sent[1]).toEqual([`${path}/restore`, { revision: 1 }]);
    const facts = document.querySelector('[data-facts]') as HTMLElement;
    expect(facts.textContent).toContain('StatusCurrent');
    expect([...facts.querySelectorAll('dt')].find((dt) => dt.textContent === 'Restored')?.nextElementSibling?.textContent).toBe(`by ada, ${dateTimeWords(NOW - MINUTE, NOW)}`);
    expect(document.querySelector('[data-spore-retired]')).toBeNull();
    expect(rawIdsInPage()).toEqual([]);

    cleanup();
    state = 'retired';
    routes['/auth/me'] = () => Response.json(dashboardMe({ sub: '2', login: 'lin', member: { id: 'mem_Hn5pC0dJfA9sEu', label: 'Lin', role: 'member' as const } }));
    mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    await screen.findByRole('heading', { level: 1 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(document.querySelector('[data-spore-retired]')?.textContent).toContain(`Retired by ada, ${dateTimeWords(NOW - MINUTE, NOW)}.`);
    expect(document.querySelector('[data-spore-author]')?.textContent).toBe('Saved by ada.');
    expect(document.querySelector('[data-spore-change]')).toBeNull();
  });

  it('changes only the revision an admin was asked about, and keeps the dialog open with the reload advice when the server holds a newer one', async () => {
    const path = `/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`;
    let posts = 0, revision = 0;
    const routes = base({ [`/api/projects/${MYCO}/sessions/s1`]: () => sessionAnswer });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'https://s');
      if (init?.method === 'POST') {
        posts += 1;
        return Response.json({ error: 'spore_changed', message: 'changed', status: 'obsolete', revision: 1 }, { status: 409 });
      }
      if (url.pathname === path) return article({ status: 'active', revision }, { supersededBy: [], supersedes: [] });
      return routes[url.pathname]?.() ?? new Response(null, { status: 404 });
    }) as typeof fetch;
    const client = mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    const before = (await screen.findByRole('heading', { level: 1 })).textContent;
    fireEvent.click(await screen.findByRole('button', { name: 'Retire' }));
    const asked = await screen.findByRole('dialog');
    fireEvent.change(within(asked).getByLabelText('Why it no longer holds'), { target: { value: 'Out of date' } });
    revision = 1;
    await act(() => client.invalidateQueries({ queryKey: ['spore'] }));
    expect((await within(asked).findByRole('alert')).textContent).toContain('This spore changed while this was open');
    fireEvent.click(within(asked).getByRole('button', { name: 'Retire spore' }));
    expect(posts).toBe(0);
    fireEvent.click(within(asked).getByRole('button', { name: 'Cancel' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Retire' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Why it no longer holds'), { target: { value: 'Out of date' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Retire spore' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Reload the page and try again');
    expect(posts).toBe(1);
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect((within(dialog).getByLabelText('Why it no longer holds') as HTMLTextAreaElement).value).toBe('Out of date');
    expect(document.querySelector('[data-spore-status]')).toBeNull();
    expect(document.querySelector('[data-spore-retired]')).toBeNull();
    expect(document.querySelector('[data-spore-title]')!.textContent).toBe(before);
  });

  it('tells a linked spore that could not be read from one the project no longer holds', async () => {
    let failing = true;
    const other = `/api/projects/${MYCO}/spores/gotcha-0a1b2c3d`;
    server(base({
      [`/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`]: () => article({ status: 'active' }, { supersededBy: [] }),
      [other]: () => new Response(null, { status: failing ? 500 : 404 }),
    }));
    mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    const linked = await screen.findByRole('list', { name: 'What it replaced' });
    const retry = await within(linked).findByRole('button', { name: 'Retry' });
    expect(linked.textContent).not.toContain('no longer holds');
    failing = false;
    fireEvent.click(retry);
    await waitFor(() => expect(linked.textContent).toContain('no longer holds'));
  });

  it('erases only the revision an admin was asked about, then shows none of its words even when every later read fails, and names linked records without theirs', async () => {
    const path = `/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`;
    const sent: unknown[] = [];
    let revision = 3;
    const other = { id: 'gotcha-7a8b9c0d', line: 'Never commit heliotrope again.' };
    const routes = base({
      [`/api/projects/${MYCO}/sessions/s1`]: () => Response.json(sessionBody),
      [`/api/projects/${MYCO}/spores/${other.id}`]: neighbour(other.id, other.line),
    });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, 'https://s');
      if (init?.method === 'POST') {
        sent.push([url.pathname, JSON.parse(String(init.body))]);
        return Response.json({ spore: 'gotcha-1a2b3c4d', status: 'superseded', revision: revision + 1, erased_at: NOW - MINUTE, erased_by: 'mem_q3Vb8xRk2LmT7wYz', already: false, not_erased: [] });
      }
      if (url.pathname === path) return sent.length > 0 ? new Response(null, { status: 500 })
        : article({ revision, content: 'heliotrope is the password', agentLine: 'Use heliotrope.', filePath: 'heliotrope.md', properties: '{"w":"heliotrope"}', contentHash: 'heliotrope' }, { supersededBy: [other.id], supersedes: [] });
      return routes[url.pathname]?.() ?? new Response(null, { status: 404 });
    }) as typeof fetch;
    const client = mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
    await screen.findByRole('link', { name: other.line });
    await screen.findByText('Flaky test port collision fixed');
    fireEvent.click(await screen.findByRole('button', { name: 'Erase' }));
    const dialog = await screen.findByRole('dialog', { name: 'Erase this spore?' });
    for (const warning of ['This can’t be undone.', 'A current spore is retired by this.', 'The explanation of a curation decision it took part in', 'The session it was learned from', 'Records of Myco’s runs', 'Backups and recovery copies']) expect(dialog.textContent).toContain(warning);

    revision = 4;
    await act(() => client.invalidateQueries({ queryKey: ['spore'] }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('This spore changed while this was open');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Erase for good' }));
    expect(sent).toEqual([]);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Erase' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Erase for good' }));

    await waitFor(() => expect(document.querySelector('[data-spore-erased]')?.textContent).toContain(`Erased by Ada, ${dateTimeWords(NOW - MINUTE, NOW)}.`));
    expect(sent).toEqual([[`${path}/erase`, { revision: 4 }]]);
    expect(document.querySelector('[data-spore-status]')?.textContent).toBe('Replaced, erased');
    const cached = client.getQueryData(['spore', MYCO, 'gotcha-1a2b3c4d']);
    expect(cached).toMatchObject({ spore: { properties: null, contentHash: null } });
    expect(JSON.stringify(cached)).not.toContain('heliotrope');
    const page = document.querySelector('[data-spore-article]') as HTMLElement;
    for (const words of ['heliotrope', 'Flaky test port collision fixed']) expect(page.textContent).not.toContain(words);
    expect(within(page).getByRole('list', { name: 'What replaced it' }).querySelector('a')?.getAttribute('href')).toBe(`/p/${MYCO}/spores/${other.id}`);
    expect(within(page).getByRole('link', { name: 'Open the session →' })).toBeTruthy();
    for (const name of ['Erase', 'Restore', 'Retire']) expect(within(page).queryByRole('button', { name })).toBeNull();
  });
it('an admin sees the whole undo plan on a source page and confirms once, then sees the restored reason',async()=>{
  const path=`/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`;
  const view={unit:{id:'run_undo',kind:'answer',undoneAt:null as number|null,undoneBy:null,undoneLabel:null as string|null},restore:[{id:'gotcha-1a2b3c4d',label:'The original situation.'}],retire:[{id:'gotcha-output',label:'The combined situation.'}],blocker:null};
  let undid=false;
  const {requested}=server(base({
    [path]:()=>article({status:undid?'active':'consolidated',sessionId:null},{supersededBy:undid?[]:['gotcha-output'],supersedes:[],resolution:undid?{action:'restore',author:ADMIN.member.id,authorKind:'member',reason:'Curation undone by Ada. Original notes restored.',createdAt:NOW,newSporeId:null}:null}),
    [path+'/curation']:()=>Response.json({curation:{...view,unit:{...view.unit,undoneAt:undid?NOW:null,undoneLabel:undid?'Ada':null}}}),
    [`/api/projects/${MYCO}/spores/gotcha-output`]:neighbour('gotcha-output','The combined situation.'),
    [`/api/projects/${MYCO}/curation/run_undo/undo`]:()=>{undid=true;return Response.json({ok:true,curation:{...view,unit:{...view.unit,undoneAt:NOW,undoneLabel:'Ada'}}});},
  }));
  mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
  fireEvent.click(await screen.findByRole('button',{name:'Undo curation'}));
  const dialog=await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('It all happens at once, or not at all.');
  expect(within(dialog).getByRole('link',{name:'The original situation.'}).getAttribute('href')).toBe(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);
  expect(within(dialog).getByRole('link',{name:'The combined situation.'})).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button',{name:'Undo curation'}));
  expect(await screen.findByText('This curation was undone by Ada.')).toBeTruthy();
  expect(await screen.findByText('Curation undone by Ada. Original notes restored.')).toBeTruthy();
  expect(requested.filter(path=>path.endsWith('/undo'))).toHaveLength(1);
  expect(rawIdsInPage()).toEqual([]);
});

it.each([{kind:'merge',status:'obsolete',word:'Retired'},{kind:'resolution',status:'active',word:'Current'}])('leaves a $word target out of retirement for a $kind undo',async({kind,status,word})=>{
  const path=`/api/projects/${MYCO}/spores/gotcha-1a2b3c4d`;
  const label='The existing replacement guidance.';
  server(base({
    [path]:()=>article({status,sessionId:null},{supersededBy:[],supersedes:[]}),
    [path+'/curation']:()=>Response.json({curation:{unit:{id:'one-operation',kind,undoneAt:null,undoneBy:null,undoneLabel:null},
      restore:[{id:'original-note',label:'The original guidance.'}],retire:[],leave:[{id:'gotcha-1a2b3c4d',label,status}],blocker:null}}),
  }));
  mount(`/p/${MYCO}/spores/gotcha-1a2b3c4d`);fireEvent.click(await screen.findByRole('button',{name:'Undo curation'}));
  const dialog=await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('Spores listed as left stay as they are.');
  expect(within(dialog).queryByRole('heading',{name:'Spores it wrote, to retire'})).toBeNull();
  expect(within(dialog).getByRole('heading',{name:'Spores left as they are'})).toBeTruthy();
  expect(within(dialog).getByRole('link',{name:label})).toBeTruthy();expect(dialog.textContent).toContain('— '+word);
});

});
