import { exchangeWords, type FamilyExchange } from '@goondocks/myco-shared/session-family';
import { MYCO } from '@goondocks/myco-shared/activity/plugins';
import { pluginList, ROUTR } from '../helpers/plugins';
import { actionWords } from '@goondocks/myco-shared/activity/words';
import { sessionEvidence } from '@myco-server-worker/read/session-evidence.js';
/**
 * Sessions: the table across every project and within one, and a session's
 * reading page with what came of it, its conversation, its tabs, its raw data
 * and an admin's actions.
 *
 * The clock is held at a fixed afternoon so every instant below sits on the day
 * it names, whatever the machine's own time.
 */
import { dashboardMe } from '../helpers/dashboard-permissions';
import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from 'bun:test';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

import App from '../../packages/myco-server/ui/src/App';
import { AppearanceProvider } from '../../packages/myco-server/ui/src/providers/appearance';
import { sessionListPath } from '../../packages/myco-server/ui/src/hooks/use-sessions';
import { displayPrompt, promptDisplay } from '@goondocks/myco-shared/prompt-text';
import { rawIdsIn } from '../helpers/raw-ids';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Tuesday, September 29 2026, 16:00 local. */
const NOW = new Date(2026, 8, 29, 16, 0, 0).getTime();
const TODAY = new Date(2026, 8, 29).getTime();

const ADMIN = { sub: '1', login: 'ada', member: { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin' as const } };
const MEMBER = { sub: '2', login: 'lin', member: { id: 'mem_Hn5pC0dJfA9sEu', label: 'Lin', role: 'member' as const } };
const PROJECTS = { projects: [
  { projectId: 'x', name: 'Project X', createdAt: 0, sessionCount: 3, lastActivityAt: NOW },
  { projectId: 'y', name: 'Atlas web', createdAt: 0, sessionCount: 1, lastActivityAt: NOW - HOUR },
] };
const MEMBERS = { members: [
  { id: 'mem_q3Vb8xRk2LmT7wYz', label: 'Ada', role: 'admin', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 },
  // Joined without a name: the label is only the id, so the filter cannot offer this member without showing it.
  { id: 'mem_Hn5pC0dJfA9sEu', label: 'mem_Hn5pC0dJfA9sEu', role: 'member', linked: true, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 1 },
  { id: 'mem_harness', label: 'harness', role: 'admin', linked: false, createdAt: 0, revokedAt: null, revokedBy: null, liveCredentials: 0 },
] };

const KEY_TEXT = 'a'.repeat(64);
const KEY_IMG = 'b'.repeat(64);
const KEY_SVG = 'c'.repeat(64);
const KEY_SEG = 'd'.repeat(64);
const BLOB = (key: string) => `/api/projects/x/blobs/${key}?raw=71`;
const P1 = '00000000-0000-7000-8000-000000000001';
const P2 = '00000000-0000-7000-8000-000000000002';
const P3 = '00000000-0000-7000-8000-000000000003';
const P4 = '00000000-0000-7000-8000-000000000004';

/** A session as the server serves it: listed across projects, or read on its own. */
/** The server's default idle close: a row with no end is live this long past its last receipt, as the server sends it. */
const IDLE_CLOSE = 120 * 60_000;
const session = (over: Record<string, unknown> = {}) => withLiveUntil({
  projectId: 'x', sessionId: 's1', machineId: 'mac-1', createdByTokenId: 'mt_0123456789abcdef', firstReceivedAt: NOW - HOUR, lastReceivedAt: NOW - MINUTE,
  agent: 'claude-code', branch: 'main', startedAt: NOW - HOUR, endedAt: null, endedBy: null, endedByLabel: null, originPath: '/repo', startedBy: null, continues: null, parentReason: null,
  memberId: 'mem_q3Vb8xRk2LmT7wYz', memberLabel: 'Ada', runtimeLabel: 'Ada’s studio Mac', runtimeKind: 'cli',
  title: null, summary: null, titledAt: null, label: 's1', promptCount: 2, toolCallCount: 3, activityBuckets: [1, 0, 0, 0, 0, 0, 0, 1],
  ...over,
});
const withLiveUntil = <T extends { endedAt: unknown; lastReceivedAt: unknown }>(row: T) => ({ liveUntil: row.endedAt === null ? (row.lastReceivedAt as number) + IDLE_CLOSE : null, lastActiveAt: row.lastReceivedAt, ...row });
const page = (rows: unknown[], cursor: string | null = null) => Response.json({ rows, cursor });
const counts = { prompts: 1, userPrompts: 1, mycoCalls: 0, toolsUsed: {}, toolsWithTurns: [], toolCalls: 3, failedTools: 0, responses: 1, plans: 0, attachments: 2 };
const NO_OUTCOME = { runs: [], spores: { total: 0, items: [] } };
const DELETABLE = { by: 'you', contents: { subagents: 1, plans: 0, attachments: 2, spores: 3 } };
const detail = (over: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) =>
  Response.json({ ...sessionEvidence(String(over.agent ?? 'claude-code'), { turns: Number((extra.counts as typeof counts | undefined)?.prompts ?? counts.prompts), userTurns: Number((extra.counts as typeof counts | undefined)?.userPrompts ?? counts.userPrompts), prompts: counts.prompts, instructionPrompts: counts.userPrompts, userPrompts: counts.userPrompts, replies: counts.responses, toolCalls: counts.toolCalls, failedTools: counts.failedTools, mycoCalls: counts.mycoCalls, filesEdited: 0, toolEvidenceReady: true, nestedToolCalls: 0, plans: counts.plans, attachments: counts.attachments, firstPrompt: null, lastRecordAt: null }), session: session(over), untitled: null, counts: { ...counts, promptEntries: counts.prompts }, release: null, outcome: NO_OUTCOME, deletion: DELETABLE, projectId: 'x', ...extra });

const turn = (over: Record<string, unknown> = {}) => ({
  promptId: P1, origin: 'user', promptKind: null, threadLabel: null, preview: 'Please rename the project card', textChars: 30, blobKey: null,
  createdAt: NOW - 3000, toolCallCount: 1, responseCount: 1, childCount: 0, planCount: 0, attachmentCount: 0,
  headline: null, signal: null, marks: null, failedTools: 0, mycoCalls: 0, toolsUsed: {}, toolRollup: null, lead: null, ...over,
});

const originalFetch = globalThis.fetch;
// jsdom lays nothing out, so it has no scrollIntoView; Radix's select calls it as it opens.
(window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView ??= () => undefined;
beforeEach(() => { setSystemTime(new Date(NOW)); });
afterEach(() => { cleanup(); globalThis.fetch = originalFetch; setSystemTime(); window.localStorage.clear(); window.sessionStorage.clear(); });

type Routes = Record<string, (init?: RequestInit, url?: URL) => Response | Promise<Response>>;

/** Answers a path with its query first, then the path alone, handing the route the request's URL; anything else is 404. Records every request. */
function server(routes: Routes): { requested: string[] } {
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(href, 'https://s');
    requested.push(url.pathname + url.search);
    return routes[url.pathname + url.search]?.(init, url) ?? routes[url.pathname]?.(init, url) ?? new Response(null, { status: 404 });
  }) as typeof fetch;
  return { requested };
}

const base = (extra: Routes = {}, me: unknown = ADMIN): Routes => ({
  '/auth/me': () => Response.json(dashboardMe(me)),
  '/api/status': () => Response.json({ target: 'bun' }),
  '/api/projects': () => Response.json(PROJECTS),
  '/api/members': () => Response.json(MEMBERS),
  ...extra,
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}{location.search}</div>;
}

function mount(path: string, client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  render(<AppearanceProvider><QueryClientProvider client={client}><MemoryRouter initialEntries={[path]}><App /><LocationProbe /></MemoryRouter></QueryClientProvider></AppearanceProvider>);
  return client;
}

const location = () => screen.getByTestId('location').textContent;

/** Visible text carrying a raw id, outside the facts panel and the test's own location probe. */
const rawIdsInPage = (): string[] => rawIdsIn(document.body, ['[data-testid="location"]']);

const listPath = (filters: Parameters<typeof sessionListPath>[0]) => sessionListPath(filters);

describe('the sessions table', () => {
  it('pages with Show more, keeping the filters on the next page, and lists a session the order revised onto two pages once', async () => {
    const first = [session({ sessionId: 'a', title: 'session a', startedAt: NOW - 1000, endedAt: NOW }), session({ sessionId: 'b', title: 'session b', startedAt: NOW - 2000, endedAt: NOW })];
    const second = [session({ sessionId: 'b', title: 'session b refined', startedAt: NOW - 4000, endedAt: NOW }), session({ sessionId: 'c', title: 'session c', startedAt: NOW - 5000, endedAt: NOW })];
    const path = listPath({ projectId: 'x', agent: 'codex' });
    const { requested } = server(base({ [path]: () => page(first, 'c1'), [`${path}&cursor=c1`]: () => page(second), '/api/sessions': () => page([]) }));
    mount('/p/x/sessions?agent=codex');
    expect(await screen.findByText('session a')).toBeTruthy();
    expect(screen.getByText('Showing 2 sessions')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(screen.getByText('session c')).toBeTruthy());
    // The next page is the same read with its cursor: the agent rides along.
    const cursorRead = new URL(requested.find((p) => p.includes('cursor=c1'))!, 'https://s').searchParams;
    expect([cursorRead.get('agent'), cursorRead.get('project')]).toEqual(['codex', 'x']);
    expect(screen.queryAllByText('session b')).toHaveLength(0);
    expect(screen.queryAllByText('session b refined')).toHaveLength(1);
    expect(screen.getByText('Showing 3 sessions')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
  });
});

describe('deleting several of one’s own sessions', () => {
  const mine = [1, 2, 3].map((n) => session({ sessionId: `own-${n}`, title: `Own ${n}`, memberId: MEMBER.member.id, endedAt: NOW - MINUTE, ...(n === 3 ? { projectId: 'y' } : {}) }));
  const answers = (asked: unknown[], failures = 0): Routes => {
    const delivery = (projectId: string): Routes[string] => (init, url) => {
      if (init?.method !== 'POST') return Response.json({ own: projectId === 'y' ? [] : url!.searchParams.getAll('session'), shared: projectId === 'y' ? 1 : 0, absent: 0, contents: { subagents: 1, plans: 0, attachments: 0, spores: 2 } });
      asked.push([projectId, JSON.parse(String(init.body))]);
      if (asked.length <= failures) return new Response(null, { status: 503 });
      return Response.json({ deleted: 2, shared: 0, absent: 0 }, { status: 202 });
    };
    return base({ '/api/sessions': (_init, url) => page(url!.searchParams.get('live') === null && url!.searchParams.get('member') === MEMBER.member.id ? mine : []),
      '/api/projects/x/own-sessions/deletion': delivery('x'), '/api/projects/y/own-sessions/deletion': delivery('y') }, MEMBER);
  };

  it('is offered on one’s own list alone, asks once, and says how many were deleted and why the others were not', async () => {
    const asked: unknown[] = [];
    server(answers(asked, 1));
    mount(`/sessions?member=${ADMIN.member.id}`);
    await screen.findByText('No sessions match.');
    expect(screen.queryByText('Select the sessions you want to delete.')).toBeNull();
    cleanup();

    mount(`/sessions?member=${MEMBER.member.id}`);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Own 1' }));
    expect(location()).toBe(`/sessions?member=${MEMBER.member.id}`);
    expect(screen.getByText('1 session selected.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Select all shown' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete the selected sessions?' });
    const confirm = await within(dialog).findByRole('button', { name: 'Permanently delete 2 sessions' });
    expect(dialog.querySelector('[data-delete-goes]')!.textContent).toBe('Deleted: their conversations and 2 sub-agents.');
    expect(dialog.querySelector('[data-delete-stays]')!.textContent).toContain('4 spores learned from them');
    const why = '1 session can’t be deleted here, because somebody else may have a part in it. Ask an admin.';
    expect(dialog.querySelector('[data-delete-kept]')!.textContent).toBe(why);
    fireEvent.click(confirm);
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Not every deletion could be confirmed. Try again to finish.');
    fireEvent.click(confirm);
    expect((await screen.findByText(`2 sessions deleted. ${why}`)).getAttribute('role')).toBe('status');
    // Only what the person was shown goes: the session that was to stay is not even named.
    expect(asked.slice(1)).toEqual([['x', { sessionIds: ['own-1', 'own-2'] }]]);
    expect(screen.getByRole('checkbox', { name: 'Select Own 1' }).matches(':checked')).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Own 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete…' }));
    expect(await screen.findByRole('button', { name: 'Permanently delete 1 session' }), 'the next choice is counted anew').toBeTruthy();
  });
});

describe('the session reading page', () => {
  const OUTCOME = {
    runs: [
      { runId: 'run_a2c4e6f801', task: 'extract-curate', status: 'completed', result: 'produced', startedAt: NOW - 50 * MINUTE, completedAt: NOW - 42 * MINUTE, readAt: NOW - 49 * MINUTE, target: false, titled: false, spores: 2 },
      { runId: 'run_4f1c9a2e7b', task: 'extract-curate', status: 'failed', result: 'failed_with_output', startedAt: NOW - 70 * MINUTE, completedAt: NOW - 64 * MINUTE, readAt: null, target: false, titled: false, spores: 1 },
      { runId: 'run_7d1e2f3b51', task: 'title-summary', status: 'completed', result: 'produced', startedAt: NOW - 80 * MINUTE, completedAt: NOW - 79 * MINUTE, readAt: NOW - 80 * MINUTE, target: true, titled: true, spores: 0 },
      { runId: 'run_0ld7171e00', task: 'title-summary', status: 'completed', result: 'unchanged', startedAt: NOW - 3 * DAY, completedAt: NOW - 3 * DAY + MINUTE, readAt: null, target: true, titled: false, spores: 0 },
    ],
    spores: { total: 12, items: [
      { id: 'sp1', observationType: 'gotcha', status: 'active', agentLine: 'A reserved test port races the ephemeral fallback.', sessionId: 's1', createdAt: NOW - 42 * MINUTE, runId: 'run_a2c4e6f801' },
      { id: 'sp2', observationType: 'bug_fix', status: 'active', agentLine: null, sessionId: 's1', createdAt: NOW - 43 * MINUTE, runId: null },
    ] },
  };

  const familySession = (sessionId: string, label: string, over: Record<string, unknown> = {}) => ({
    projectId: 'x', projectName: null, sessionId, label, title: label, agent: 'codex', startedAt: NOW - 2 * HOUR, endedAt: NOW - HOUR, lastActiveAt: NOW - HOUR, ...over,
  });
  /** The fixture session started by a coordinator in another Project, starting a reviewer, and continued by a later session in that Project; one sub-agent ran inside it. */
  const FAMILY = {
    session: familySession('s1', 'Flaky test port collision fixed'),
    startedBy: { outside: false, projectId: 'y', sessionId: 'coordinator' }, continues: null, continued: null,
    chain: [{ relation: 'started_by', session: familySession('coordinator', 'Release checks coordinated', { projectId: 'y', projectName: 'Website', agent: 'claude-code', endedAt: null, lastActiveAt: NOW - MINUTE }) }],
    chainEnd: 'root', chainEndRelation: null, of: 's1',
    children: [
      { relation: 'started_by', session: familySession('reviewer', 'Port allocation reviewed', { startedAt: NOW - 90 * MINUTE }) },
      { relation: 'continues', session: familySession('continued', 'Port fix continued', { projectId: 'y', projectName: 'Website', startedAt: NOW - 80 * MINUTE, endedAt: null }) },
    ],
    cursor: null,
    workedWith: { more: false, rows: [{ session: familySession('pricing', 'Prices agreed', { projectId: 'y', projectName: 'Website' }), exchanges: [
      { kind: 'handed_work', given: false, title: 'Publish the price field', through: 'myco', at: NOW - 95 * MINUTE }, { kind: 'handed_work', given: true, title: null, through: 'myco', at: NOW - 99 * MINUTE },
    ] }] },
    threads: { rows: [{ id: 'thread-1', source: 'transcript', label: 'Explore', at: NOW - 100 * MINUTE }], more: false },
  };
  /** A session whose lead its reader is not told of: the one marker, whatever the reason. */
  const OUTSIDE_FAMILY = {
    ...FAMILY, startedBy: { outside: true }, chain: [], chainEnd: 'outside', chainEndRelation: 'started_by', children: [], workedWith: { rows: [], more: false }, threads: { rows: [], more: false },
  };

  const FAILED = { toolCallId: 't1', promptId: P1, toolName: 'Write', mycoTool: null, mycoOp: null, actions: [], inputPreview: 'x'.repeat(20), inputBytes: 190_000, inputTruncated: true, inputBlobKey: null, outputPreview: 'wrote it', outputBlobKey: null, success: false, outcome: 'failed', errorMessage: 'disk full', durationMs: 42, filesAffected: '["/repo/a.ts"]', createdAt: NOW - 2000, orderedAt: NOW - 2000 };

  const routes = (over: Routes = {}, me: unknown = ADMIN): Routes => base({
    '/api/projects/x/sessions/s1': () => detail({ title: 'Flaky test port collision fixed', summary: 'The test reserved a fixed port.\nIt now asks the kernel for one.', endedAt: NOW - 20 * MINUTE }, { outcome: OUTCOME, setAside: { invalid_json: 2 }, release: { state: 'released', confidence: 'high', ref: 'refs/tags/v1.2.0', reason: null, checkedAt: NOW, latestCheck: null } }),
    '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([
      turn({ promptId: P1, preview: `Please rename the project card ${'x'.repeat(130)}`, textChars: 30_000, toolCallCount: 1, responseCount: 1 }),
      turn({ promptId: P3, preview: null, textChars: null, blobKey: KEY_TEXT, toolCallCount: 2, responseCount: 0, childCount: 1, createdAt: NOW - 1000 }),
    ]),
    '/api/projects/x/sessions/s1/turns?origins=agent_dispatch%2Chook_injected%2Csystem%2Cunknown%2Cuser&limit=200&order=desc': () => page([
      turn({ promptId: P1, preview: 'Please rename the project card', toolCallCount: 1, responseCount: 1 }),
      turn({ promptId: P2, origin: 'system', preview: '<system-reminder>injected</system-reminder>', textChars: 40, toolCallCount: 0, responseCount: 0, createdAt: NOW - 2000 }),
      turn({ promptId: P3, preview: null, textChars: null, blobKey: KEY_TEXT, toolCallCount: 2, responseCount: 0, childCount: 1, createdAt: NOW - 1000 }),
    ]),
    [`/api/projects/x/sessions/s1/turns?origins=user,system,agent_dispatch,hook_injected,unknown&turn=${P1}`]: () => page([turn({ promptId: P1 })]),
    [`/api/projects/x/sessions/s1/turns?origins=user,system,agent_dispatch,hook_injected,unknown&turn=${P2}`]: () => page([turn({ promptId: P2, origin: 'system' })]),
    [`/api/projects/x/sessions/s1/turns/${P1}`]: () => Response.json({
      prompt: { promptId: P1, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text: `Please rename the project card ${'x'.repeat(130)}\n\nAnd the rest of a long prompt.`, blobKey: null, createdAt: NOW - 3000 },
      responses: [{ responseId: 'r1', promptId: P1, text: 'done', blobKey: null, createdAt: NOW - 1000, orderedAt: NOW - 1000 }],
      attachments: [
        { attachmentId: 'a1', promptId: P1, blobKey: KEY_IMG, mediaType: 'image/png', byteSize: 1234, description: 'a screenshot', createdAt: NOW, orderedAt: NOW },
        { attachmentId: 'turn-file', promptId: P1, blobKey: KEY_SVG, mediaType: 'image/svg+xml', byteSize: 99, description: 'a turn diagram', createdAt: NOW, orderedAt: NOW },
      ],
      plans: [], injection: null, children: [],
    }),
    [`/api/projects/x/sessions/s1/turns/${P4}`]: () => Response.json({
      prompt: { promptId: P4, origin: 'user', promptKind: null, parentPromptId: P3, threadLabel: 'reviewer', text: 'steer it left', blobKey: null, createdAt: NOW - 900 },
      responses: [{ responseId: 'r2', promptId: P4, text: 'steered', blobKey: null, createdAt: NOW - 800 }], attachments: [], plans: [], injection: null, children: [],
    }),
    [`/api/projects/x/sessions/s1/turns/${P3}`]: () => Response.json({
      prompt: { promptId: P3, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text: null, blobKey: KEY_TEXT, createdAt: NOW - 1000 },
      responses: [], attachments: [], plans: [], injection: null,
      children: [{ prompt: { promptId: P4, origin: 'user', promptKind: null, parentPromptId: P3, threadLabel: 'reviewer', text: 'steer it left', blobKey: null, createdAt: NOW - 900 }, responses: [{ responseId: 'r2', promptId: P4, text: 'steered', blobKey: null, createdAt: NOW - 800, orderedAt: NOW - 800 }], toolCallCount: 0 }],
    }),
    [`/api/projects/x/sessions/s1/turns/${P1}/tool-calls?limit=200`]: () => page([
      FAILED,
    ]),
    '/api/projects/x/sessions/s1/plans': () => page([]),
    '/api/projects/x/sessions/s1/family': () => Response.json(FAMILY),
    '/api/projects/x/sessions/s1/unplaced': () => page([]),
    '/api/projects/x/sessions/s1/context-injections': () => page(['cortex', 'cortex:', 'cortex:'].map((kind, index) => ({
      key: String(index), kind, createdAt: NOW - HOUR, orderedAt: NOW - HOUR, delivery: null,
    }))),
    '/api/projects/x/sessions/s1/attachments': () => page([
      { attachmentId: 'a1', promptId: P1, blobKey: KEY_IMG, mediaType: 'image/png', byteSize: 1234, description: 'a screenshot', createdAt: NOW, orderedAt: NOW },
      { attachmentId: 'a3', promptId: '00000000-0000-7000-8000-000000000009', blobKey: KEY_IMG, mediaType: 'image/png', byteSize: 10, description: 'on a steering prompt', createdAt: NOW, orderedAt: NOW },
      { attachmentId: 'a2', promptId: null, blobKey: KEY_SVG, mediaType: 'image/svg+xml', byteSize: 99, description: 'a diagram', createdAt: NOW, orderedAt: NOW },
    ]),
    '/api/projects/x/sessions/s1/transcript': () => Response.json(transcriptPayload()),
    [`/api/projects/x/processed/prompt/${P3}`]: () => new Response('{"a":1}', { headers: { 'content-type': 'text/plain; charset=utf-8' } }),
    '/api/projects/x/sessions/s1/artifacts': () => Response.json({ rows: [], cursor: null }),
    ...over,
  }, me);

  /** Every transcript the session holds, each carrying its own segments. */
  const transcriptPayload = () => {
    const segments = [
      { baseOffset: 0, length: 4_000_000, blobKey: KEY_SEG, createdAt: NOW - 3000 },
      { baseOffset: 4_000_000, length: 3_340_032, blobKey: KEY_SEG, createdAt: NOW },
    ];
    const primary = {
      transcriptId: 'tx1', sessionId: 's1', machineId: 'mac-1', agent: 'claude-code', originPath: '/repo/.claude/s1.jsonl',
      size: 7_340_032, segmentCount: 2, firstReceivedAt: NOW - 3000, lastReceivedAt: NOW,
      role: 'primary', parsedOffset: 7_340_032, parsedAt: NOW, fidelity: 'full', parseError: null, parseFailedAt: null, segments,
    };
    return { transcript: primary, transcripts: [primary], segments };
  };

  it('tells what each declared tool was used for and counts the rest by tool, and opens the turns that used one', async () => {
    const used = { myco: 2, routr: 3 };
    const row = turn({ toolCallCount: 10, failedTools: 1, mycoCalls: 2, toolsUsed: used, toolRollup: { tools: [{ name: 'Bash', count: 5 }, { name: 'Read', count: 2 }, { name: 'other', count: 3 }],
      myco: [{ name: 'myco_search', count: 2, failed: 0 }], actions: [{ name: 'routr/launch', count: 1, failed: 0 }, { name: 'routr/wait', count: 2, failed: 1 }], told: { Bash: 3, mcp__myco__myco_search: 2 }, firstError: null, filesEdited: 0, lastRecordAt: NOW } });
    const { requested } = server({ ...routes({
      '/api/plugins': () => Response.json(pluginList(ROUTR)),
      '/api/projects/x/sessions/s1': () => detail({}, { counts: { ...counts, mycoCalls: 2, toolsUsed: used, toolsWithTurns: ['hypha', 'myco', 'routr'] } }),
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([row]),
      [`/api/projects/x/sessions/s1/turns/${P1}`]: async () => Response.json({ ...await (routes()[`/api/projects/x/sessions/s1/turns/${P1}`]!() as Response).json(), tools: {
        evidenceReady: true, complete: true, total: 10, nested: 0, failed: 2, byTool: [], files: [], filesNamed: 0, myco: [], actions: [],
        failures: [{ toolCallId: 'alone', shared: false }, { toolCallId: 'shared', shared: true }].map((each) => ({ ...FAILED, ...each, toolName: 'Bash', actions: ['routr/wait'] })) } }),
    }), '/api/projects/x/sessions/s1/turns': (_init, url) => page(url?.searchParams.get('filter') === 'routr' ? [row] : []) });
    mount('/p/x/sessions/s1');
    const use = await screen.findByTestId('tool-use');
    const chips = (tool: string) => [...use.querySelectorAll(`[data-tool-use="${tool}"] li`)].map((chip) => chip.textContent);
    expect(chips('myco')).toEqual([`${actionWords([MYCO, ROUTR], 'myco/myco_search')} ×2`]);
    expect(chips('routr')).toEqual([`${actionWords([MYCO, ROUTR], 'routr/wait')} ×2, 1 failed`, actionWords([MYCO, ROUTR], 'routr/launch')]);
    // The search is told above, so it is not among the tools that were not listed.
    expect(within(use).getByTestId('other-calls').textContent).toContain('Bash 2 · Read 2 · other 1');
    // A failure is told under what the call did, but under the command where more than that ran in it.
    const failure = (id: string) => within(use).getByTestId(`failed-call-${id}`).textContent!;
    const order = (text: string) => [text.indexOf('Bash'), text.toLowerCase().indexOf(actionWords([MYCO, ROUTR], 'routr/wait').toLowerCase())];
    expect([order(failure('alone')), order(failure('shared'))].map(([name, words]) => name! > -1 && words! > -1 && name! < words!)).toEqual([false, true]);
    expect(order(failure('alone')).every((at) => at > -1)).toBe(true);
    fireEvent.click(document.querySelector('[data-session-counts] [data-tool="routr"]')!);
    await waitFor(() => expect(requested.some((path) => path.includes('/turns?') && path.includes('filter=routr'))).toBe(true));
    expect(await screen.findByTestId(`row-${P1}`)).toBeTruthy();
    cleanup();
    // A server from before the counts is read beside a newer page.
    const { toolsUsed: _, ...older } = { ...row, toolRollup: { ...row.toolRollup!, actions: undefined, told: undefined } };
    server(routes({ '/api/plugins': () => Response.json(pluginList(ROUTR)), '/api/projects/x/sessions/s1': () => detail({}, { counts: { ...counts, toolsWithTurns: ['routr'] } }), '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([older]) }));
    mount('/p/x/sessions/s1');
    expect([...(await screen.findByTestId('tool-use')).querySelectorAll('[data-tool-use]')].map((each) => each.getAttribute('data-tool-use'))).toEqual(['myco']);
    // A tool whose messages alone are here can be filtered by as well.
    expect(within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name: ROUTR.name })).toBeTruthy();
  });

  it('links each related session to its page in its own Project, and names that Project where it is another one', async () => {
    server(routes());
    mount('/p/x/sessions/s1?tab=family');
    const family = await screen.findByRole('list', { name: 'Family' });
    const links = within(family).getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')]);
    expect(links).toEqual([['Release checks coordinated', '/p/y/sessions/coordinator'], ['Port allocation reviewed', '/p/x/sessions/reviewer'], ['Port fix continued', '/p/y/sessions/continued']]);
    expect(within(family).getAllByText('Website')).toHaveLength(2);
    // What it exchanged with another session stands apart from who started whom.
    const met = screen.getByRole('list', { name: 'Worked with' });
    expect(within(met).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/p/y/sessions/pricing']);
    for (const exchange of FAMILY.workedWith.rows[0]!.exchanges) expect(met.textContent).toContain(exchangeWords(exchange as FamilyExchange));
    cleanup();
    server(routes({ '/api/projects/x/sessions/s1': () => detail({ title: 'Flaky test port collision fixed', startedBy: FAMILY.startedBy }) }));
    mount('/p/x/sessions/s1');
    expect(await screen.findByText((_, node) => node?.tagName === 'P' && node.textContent === 'Started by Release checks coordinated in Website')).toBeTruthy();
  });

  it('answers a lead its reader cannot see with the one marker and no link everywhere, and says when a session has no family', async () => {
    server(routes({
      '/api/projects/x/sessions/s1': () => detail({ title: 'Flaky test port collision fixed', startedBy: { outside: true } }),
      '/api/projects/x/sessions/s1/family': () => Response.json(OUTSIDE_FAMILY),
    }));
    mount('/p/x/sessions/s1?tab=family');
    expect(await screen.findByText((_, node) => node?.tagName === 'P' && node.textContent === 'Started by a session you can’t see')).toBeTruthy();
    const family = await screen.findByRole('list', { name: 'Family' });
    expect(within(family).queryAllByRole('link')).toHaveLength(0);
    expect(family.textContent).toContain('A session you can’t see');
    expect(family.textContent).toContain('Started by a session you can’t see');
    cleanup();
    mount('/p/x/sessions/s1?about=1');
    const facts = await screen.findByRole('dialog', { name: 'About this session' });
    expect(await within(facts).findByText('a session you can’t see')).toBeTruthy();
    cleanup();
    server(routes({ '/api/projects/x/sessions/s1/family': () => Response.json({ ...OUTSIDE_FAMILY, startedBy: null, chainEnd: 'root', chainEndRelation: null }) }));
    mount('/p/x/sessions/s1?tab=family');
    expect(await screen.findByText('No session started this one, and none followed it.')).toBeTruthy();
    cleanup();
    server(routes({ '/api/projects/x/sessions/s1/family': () => Response.json({ ...OUTSIDE_FAMILY, startedBy: null, chainEnd: 'root', chainEndRelation: null, workedWith: FAMILY.workedWith }) }));
    mount('/p/x/sessions/s1?tab=family');
    expect(within(await screen.findByRole('list', { name: 'Worked with' })).getAllByRole('link')).toHaveLength(1);
  });

  it('keeps an admin’s delete, end and new title in the ⋯ menu, each behind a confirmation, and shows a member only a delete of what is theirs', async () => {
    let finishTitle!: () => void;
    const titleReady = new Promise<void>(resolve => { finishTitle = resolve; });
    let titled = false;
    let ended = false;
    let deleteAttempts = 0;
    const { requested } = server(routes({
      '/api/projects/x/sessions/s1': () => detail(ended ? { endedAt: NOW, endedBy: 'mem_q3Vb8xRk2LmT7wYz', endedByLabel: 'Ada' } : titled ? { title: 'Renamed the card', summary: 'Renamed it.' } : { label: 'Rename the card' }),
      '/api/projects/x/sessions/s1/title': async () => { await titleReady; titled = true; return Response.json({ outcome: 'completed', title: 'Renamed the card', summary: 'Renamed it.' }); },
      '/api/projects/x/runs/run_t1aaaaaa': () => Response.json({ run: { id: 'run_t1aaaaaa', status: 'running' }, phases: [], reports: [], projectId: 'x' }),
      '/api/projects/x/sessions/s1/end': () => { ended = true; return Response.json({ outcome: 'ended', endedAt: NOW }); },
      '/api/projects/x/sessions/s1/tombstone': () => {
        deleteAttempts += 1;
        return deleteAttempts === 1 ? new Response(null, { status: 503 }) : Response.json({ applied: true, removed: 8, blobsFreed: 2, blobsLeft: 0 });
      },
      '/api/sessions': () => page([]),
    }));
    const client = mount('/p/x/sessions/s1');
    const openMenu = async () => {
      fireEvent.keyDown(await screen.findByRole('button', { name: 'Session actions' }), { key: 'Enter' });
      return screen.findByRole('menu');
    };

    // The ask can be cancelled; a completed ask displays the saved title and summary.
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Write a new title and summary' }));
    let dialog = await screen.findByRole('dialog', { name: 'Write a new title and summary?' });
    expect(dialog.textContent).toContain('Rename the card');
    expect(dialog.textContent).toContain('spends tokens');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(requested.some((p) => p.endsWith('/title'))).toBe(false);
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'Write a new title and summary' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: 'Write a new title and summary?' })).getByRole('button', { name: 'Write a new title and summary' }));
    expect(screen.getByRole('dialog', { name: 'Write a new title and summary?' })).toBeTruthy();
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }).hasAttribute('disabled')).toBe(true));
    finishTitle();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((await screen.findByText('The new title and summary are in')).getAttribute('role')).toBe('status');
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Renamed the card'));

    // End: offered while open, named, confirmed; once ended the menu no longer offers it, and every list that shows the session is read again.
    const lists = [['sessions', 'all', listPath({ projectId: null })], ['sessions', 'live', 'all', 'x'], ['today', 'sessions', 'all', TODAY]] as const;
    for (const key of lists) client.setQueryData(key, { rows: [], cursor: null });
    expect(lists.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([false, false, false]);
    fireEvent.click(within(await openMenu()).getByRole('menuitem', { name: 'End session' }));
    dialog = await screen.findByRole('dialog', { name: 'End this session?' });
    expect(dialog.textContent).toContain('Capture isn’t stopped');
    fireEvent.click(within(dialog).getByRole('button', { name: 'End session' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(lists.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([true, true, true]));
    for (const queryKey of lists) client.removeQueries({ queryKey });
    fireEvent.click(screen.getByRole('button', { name: 'About this session' }));
    await waitFor(async () => expect((await screen.findByRole('dialog', { name: 'About this session' })).textContent).toContain('by Ada'));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'About this session' })).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(within(await openMenu()).queryByRole('menuitem', { name: 'End session' })).toBeNull();

    // Delete: names what goes and what stays, keeps the dialog open on a failure, and leaves for the list once done.
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitem', { name: 'Delete session' }));
    dialog = await screen.findByRole('dialog', { name: 'Delete this session?' });
    await within(dialog).findByRole('button', { name: 'Delete permanently' });
    expect(dialog.textContent).toContain('Permanently removes');
    expect(dialog.textContent).not.toContain('30 days');
    expect(dialog.querySelector('[data-delete-goes]')!.textContent).toBe('Deleted: its conversation, 1 sub-agent, and 2 attachments.');
    expect(dialog.querySelector('[data-delete-stays]')!.textContent).toBe('Kept for everyone: 3 spores learned from it. See them. Other sessions, including any it started, stay.');
    expect(within(dialog).getByRole('link', { name: 'See them' }).getAttribute('href')).toBe('/p/x/sessions/s1?tab=spores');
    expect(dialog.textContent).toContain('This can’t be undone');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain('Try again');
    expect(location()).toBe('/p/x/sessions/s1');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));
    await waitFor(() => expect(location()).toBe('/sessions'));
    expect(deleteAttempts).toBe(2);
    expect(rawIdsInPage()).toEqual([]);
    cleanup();

    server(routes({ '/api/projects/x/sessions/s1/tombstone': () => Response.json({ error: 'not_admin' }, { status: 403 }) }, MEMBER));
    mount('/p/x/sessions/s1');
    const menu = await openMenu();
    expect(within(menu).getAllByRole('menuitem').map((item) => item.textContent)).toEqual(['Delete session']);
    fireEvent.click(within(menu).getByRole('menuitem'));
    dialog = await screen.findByRole('dialog', { name: 'Delete this session?' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Delete permanently' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Nothing was deleted: somebody else may now have a part in this session. Ask an admin to delete it.');
    for (const [deletion, said] of [[{ by: 'administrator' }, 'Only an admin can delete this session, because somebody else may have a part in it.'], [null, undefined]] as const) {
      cleanup();
      server(routes({ '/api/projects/x/sessions/s1': () => detail({}, { deletion }) }, MEMBER));
      mount('/p/x/sessions/s1');
      await screen.findByRole('heading', { level: 1 });
      expect(screen.queryByRole('button', { name: 'Session actions' })).toBeNull();
      expect(document.querySelector('[data-delete-note]')?.textContent).toBe(said);
    }
  });

  it('continues every turn collection and steering replies, retaining content when a page fails', async () => {
    const prompt = (id: string, text: string) => ({ promptId: id, origin: 'user', promptKind: null, parentPromptId: null, threadLabel: null, text, blobKey: null, createdAt: NOW });
    const replies = (offset: number, length: number, parent = P1) => Array.from({ length }, (_, i) => ({ responseId: `${parent}-reply-${offset + i}`, promptId: parent, text: `Reply ${parent} ${offset + i}`, blobKey: null, createdAt: NOW, orderedAt: NOW }));
    const attachments = (offset: number, length: number) => Array.from({ length }, (_, i) => ({ attachmentId: `file-${offset + i}`, promptId: P1, blobKey: KEY_TEXT, mediaType: 'application/pdf', byteSize: 1, description: `File ${offset + i}`, createdAt: NOW, orderedAt: NOW }));
    const plans = (offset: number, length: number) => Array.from({ length }, (_, i) => ({ planKey: `plan-${offset + i}`, promptId: P1, title: `Plan ${offset + i}`, status: 'draft', content: null, blobKey: null, originPath: null, progress: '', updatedBy: null, createdAt: NOW, updatedAt: NOW, orderedAt: NOW }));
    const children = (offset: number, length: number) => Array.from({ length }, (_, i) => ({ prompt: prompt(`child-${offset + i}`, `Steering ${offset + i}`), toolCallCount: 0, responses: offset + i === 0 ? replies(0, 50, 'child-0') : [], responsesCursor: offset + i === 0 ? 'child-next' : null }));
    let failReplies = true;
    const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
    const { requested } = server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ responseCount: 51, childCount: 51, attachmentCount: 51, planCount: 51, toolCallCount: 0 })]),
      [turnPath]: () => Response.json({ prompt: prompt(P1, 'Turn with many parts'), responses: replies(0, 50), attachments: attachments(0, 50), plans: plans(0, 50), children: children(0, 50), injection: null, cursors: { responses: 'next', attachments: 'next', plans: 'next', children: 'next' } }),
      [`${turnPath}?collection=responses&cursor=next`]: () => failReplies ? new Response(null, { status: 503 }) : page(replies(50, 1)),
      [`${turnPath}?collection=attachments&cursor=next`]: () => page(attachments(50, 1)),
      [`${turnPath}?collection=plans&cursor=next`]: () => page(plans(50, 1)),
      [`${turnPath}?collection=children&cursor=next`]: () => page(children(50, 1)),
      '/api/projects/x/sessions/s1/turns/child-0?collection=responses&cursor=child-next': () => page(replies(50, 1, 'child-0')),
    }));
    mount('/p/x/sessions/s1', new QueryClient({ defaultOptions: { queries: { retry: false } } }));
    const body = await screen.findByText('Turn with many parts');
    const card = body.closest('article')!;
    for (const label of ['attachments', 'plans', 'steering prompts']) fireEvent.click(within(card).getByRole('button', { name: `Show more ${label}` }));
    expect(await screen.findByText('Download File 50')).toBeTruthy();
    expect(await screen.findByText('Plan 50')).toBeTruthy();
    expect(await screen.findByText('Steering 50')).toBeTruthy();
    const firstChild = screen.getAllByTestId(/^turn-child-/)[0]!;
    fireEvent.click(await within(firstChild).findByRole('button', { name: 'Show more replies' }));
    expect(await screen.findByText('Reply child-0 50')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Show more replies' }));
    expect(await within(card).findByRole('alert')).toBeTruthy();
    expect(within(card).getByText(`Reply ${P1} 49`)).toBeTruthy();
    failReplies = false;
    fireEvent.click(within(card).getByRole('button', { name: 'Retry reading replies' }));
    expect(await screen.findByText(`Reply ${P1} 50`)).toBeTruthy();
    expect(requested.filter((path) => path.includes('collection=children'))).toHaveLength(1);
  });

  for (const refresh of ['cached', 'failed', 'fresh'] as const) {
    it(`inserted first-page replies appear once with ${refresh} parent detail and retained continuations`, async () => {
      let changed = false;
      const reply = (id: number) => ({ responseId: `insert-reply-${id}`, promptId: P1, text: `Inserted-page reply ${id}`, blobKey: null, createdAt: NOW, orderedAt: NOW });
      const original = Array.from({ length: 61 }, (_, i) => reply(i + 1));
      const inserted = reply(25.5);
      const current = () => changed ? [...original.slice(0, 25), inserted, ...original.slice(25)] : original;
      const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
      const body = () => Response.json({
        prompt: { promptId: P1, origin: 'user', text: 'A turn with shifting pages', blobKey: null, createdAt: NOW },
        responses: current().slice(0, 50), attachments: [], plans: [], children: [], injection: null,
        cursors: { responses: changed ? 'new' : 'old', attachments: null, plans: null, children: null },
      });
      const { requested } = server(routes({
        '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ responseCount: 62, toolCallCount: 0 })]),
        [turnPath]: () => changed && refresh === 'failed' ? new Response(null, { status: 503 }) : body(),
        [`${turnPath}?collection=responses`]: () => page(current().slice(0, 50), changed ? 'new' : 'old'),
        [`${turnPath}?collection=responses&cursor=old`]: () => page(original.slice(50)),
        [`${turnPath}?collection=responses&cursor=new`]: () => page([current()[49]!, ...current().slice(50)]),
      }));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
      mount('/p/x/sessions/s1', client);
      await screen.findByText('A turn with shifting pages');
      expect(requested.some((path) => path.includes('collection='))).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Show more replies' }));
      expect(await screen.findByText('Inserted-page reply 61')).toBeTruthy();
      changed = true;
      if (refresh === 'fresh') {
        await act(async () => { await client.invalidateQueries({ queryKey: ['turn', 'x', 's1', P1], exact: true }); });
      } else {
        cleanup();
        if (refresh === 'failed') client.setQueryDefaults(['turn', 'x', 's1', P1], { staleTime: 0 });
        mount('/p/x/sessions/s1', client);
      }
      fireEvent.click(await screen.findByRole('button', { name: '61 earlier replies' }));
      expect(await screen.findByText('Inserted-page reply 25.5')).toBeTruthy();
      await waitFor(() => expect(screen.getAllByTestId('turn-response')).toHaveLength(62));
      for (const row of [...original, inserted]) expect(screen.getAllByText(row.text)).toHaveLength(1);
      expect(screen.queryByRole('button', { name: 'Show more replies' })).toBeNull();
      if (refresh === 'failed') expect(await screen.findByText(/Showing the last successful this turn read/)).toBeTruthy();
      if (refresh === 'cached') expect(requested.filter((path) => path === turnPath)).toHaveLength(1);
    });
  }

  it('overlapping plan identities retain the latest status and every final plan', async () => {
    const plan = (id: number, status = 'draft') => ({ planKey: `merge-plan-${id}`, promptId: P1, title: `Merge plan ${id}`, status, content: null, blobKey: null, originPath: null, progress: '', updatedBy: null, createdAt: NOW, updatedAt: NOW, orderedAt: NOW });
    const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
    server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ planCount: 51, toolCallCount: 0 })]),
      [turnPath]: () => Response.json({ prompt: { promptId: P1, text: 'Plans sharing page boundaries', blobKey: null, origin: 'user', createdAt: NOW }, responses: [], attachments: [], children: [], injection: null, plans: Array.from({ length: 50 }, (_, i) => plan(i + 1)), cursors: { plans: 'next' } }),
      [`${turnPath}?collection=plans&cursor=next`]: () => page([plan(1, 'completed'), plan(51)]),
    }));
    mount('/p/x/sessions/s1');
    await screen.findByText('Plans sharing page boundaries');
    fireEvent.click(screen.getByRole('button', { name: 'Show more plans' }));
    expect(await screen.findByText('Merge plan 51')).toBeTruthy();
    expect(screen.getAllByText('Merge plan 1')).toHaveLength(1);
    expect(screen.getByText('Merge plan 1').closest('[data-plan-line]')?.getAttribute('data-plan-line')).toBe('completed');
    expect(screen.getByTestId('turn-plans').children).toHaveLength(51);
  });

  it('hides a plan envelope only once the page shows that plan, and shows the reply as written until then', async () => {
    const turnPath = `/api/projects/x/sessions/s1/turns/${P1}`;
    const reply = (id: string, text: string) => ({ responseId: id, promptId: P1, text, blobKey: null, createdAt: NOW, orderedAt: NOW });
    const plan = (key: string, content: string) => ({ planKey: key, promptId: P1, title: key, status: 'active', content, blobKey: null, originPath: null, progress: '', updatedBy: null, createdAt: NOW, updatedAt: NOW, orderedAt: NOW });
    server(routes({
      '/api/projects/x/sessions/s1/turns?origins=user&limit=200&order=desc': () => page([turn({ planCount: 2, responseCount: 2, toolCallCount: 0 })]),
      [turnPath]: () => Response.json({ prompt: { promptId: P1, text: 'Plan it', blobKey: null, origin: 'user', createdAt: NOW }, attachments: [], children: [], injection: null,
        responses: [reply('only', '<ultraplan>\n# Shown plan\n</ultraplan>'), reply('said', 'Looking now.\n\n<ultraplan>\n# Shown plan\n</ultraplan>\n\n<ultraplan>\n# Later plan\n</ultraplan>\n\nDone <ultraplan>unclosed')],
        plans: [plan('Shown', '# Shown plan')], cursors: { plans: 'next' } }),
      [`${turnPath}?collection=plans&cursor=next`]: () => page([plan('Later', '# Later plan')]),
    }));
    mount('/p/x/sessions/s1');
    const said = await screen.findByTestId('turn-response');
    expect(said.textContent).toContain('Looking now.');
    expect(said.textContent).toContain('Done <ultraplan>unclosed');
    expect(said.textContent).not.toContain('# Shown plan');
    expect(said.textContent).toContain('# Later plan');
    fireEvent.click(screen.getByRole('button', { name: 'Show more plans' }));
    expect(await within(await screen.findByTestId('turn-plans')).findByText('Later')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('turn-response').textContent).not.toContain('# Later plan'));
    fireEvent.click(screen.getByRole('button', { name: '1 earlier reply' }));
    expect(await screen.findByText('This reply is a plan.')).toBeTruthy();
  });

  const spore = (over: Record<string, unknown>) => ({ id: 'sp1', agentId: 'agent_1', sessionId: 's1', promptId: null, observationType: 'gotcha', status: 'active', content: 'The cache lies after a rebase.', agentLine: null, context: null, importance: 8, filePath: null, tags: null, contentHash: null, properties: null, createdAt: NOW - MINUTE, updatedAt: null, embedded: 0, ...over });
  const listed = (name: string) => within(screen.getByRole('list', { name })).getAllByRole('listitem');

  /**
   * The spores route as the store pages it: newest first with the id breaking a tie, a page continuing after the
   * spore its cursor names, `cursor` null on the last page, and `total` counted as each page is read.
   */
  const sporeStore = (held: ReturnType<typeof spore>[], total: () => number = () => held.length) => {
    const order = (a: ReturnType<typeof spore>, b: ReturnType<typeof spore>) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    return (url: URL) => {
      const rows = [...held].sort(order);
      const cursor = url.searchParams.get('cursor');
      const [at, id] = cursor === null ? [Infinity, ''] : [Number(cursor.slice(0, cursor.indexOf(':'))), cursor.slice(cursor.indexOf(':') + 1)];
      const after = rows.filter((r) => r.createdAt < at || (r.createdAt === at && r.id < id));
      const page = after.slice(0, 25);
      const last = page.at(-1);
      const next = after.length > 25 && last !== undefined ? `${last.createdAt}:${last.id}` : null;
      return Response.json({ spores: page, cursor: next, hasMore: next !== null, total: total(), maxPage: 200 });
    };
  };

  it('continues after the last spore shown when spores are written between pages: none repeats, none older is skipped, and a stale total ends nothing', async () => {
    const held = Array.from({ length: 27 }, (_, i) => spore({ id: `live-${String(i).padStart(2, '0')}`, content: `Live spore ${i}`, createdAt: NOW - (i + 1) * MINUTE }));
    let reads = 0;
    // The first page counts 25: the total was read before the last two older spores were backfilled.
    const store = sporeStore(held, () => (reads === 1 ? 25 : held.length));
    server(routes({ '/api/projects/x/spores': (_, url) => {
      reads += 1;
      if (reads === 2) {
        // Between the pages a new spore arrives and an older one is backfilled.
        held.push(spore({ id: 'arrived', content: 'Arrived between pages', createdAt: NOW }));
        held.push(spore({ id: 'backfilled', content: 'Backfilled from an import', createdAt: NOW - 100 * MINUTE }));
      }
      return store(url!);
    } }));
    mount('/p/x/sessions/s1?tab=spores');
    await screen.findByRole('list', { name: 'Spores' });
    expect(listed('Spores')).toHaveLength(25);
    expect(screen.getByText('Showing 25 of 25 spores')).toBeTruthy();
    // The page answered a cursor, so more is offered whatever the total says.
    fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
    await waitFor(() => expect(listed('Spores')).toHaveLength(28));
    const shown = within(screen.getByRole('list', { name: 'Spores' })).getAllByRole('link').map((a) => a.getAttribute('href'));
    expect(new Set(shown).size).toBe(28);
    expect(shown.slice(-3)).toEqual(['/p/x/spores/live-25', '/p/x/spores/live-26', '/p/x/spores/backfilled']);
    expect(shown).not.toContain('/p/x/spores/arrived');
    expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    expect(reads).toBe(2);
  });
  const plan = (over: Record<string, unknown> = {}) => ({ planKey: 'plan-1', promptId: P1, title: 'Ship the thing', status: 'in_progress', content: '# Plan\n- [x] one\n- [ ] two', blobKey: null, originPath: '.claude/plans/ship.md', progress: '1/2', updatedBy: null, createdAt: NOW - 5000, updatedAt: NOW - HOUR, orderedAt: NOW - HOUR, ...over });

  it('folds the transcript, context and attachments into Raw data, links the transcript by piece, and never fetches its bytes', async () => {
    const { requested } = server(routes());
    mount('/p/x/sessions/s1?about=1');
    const raw = await screen.findByRole('region', { name: 'Raw data' });
    expect(requested.some((p) => p.endsWith('/transcript'))).toBe(false);
    const errors = spyOn(console, 'error');
    try {
      fireEvent.click(within(raw).getByRole('button', { name: 'Raw data' }));
      const transcript = await within(raw).findByRole('region', { name: 'Transcript files' });
      expect(await within(transcript).findByText('The session’s transcript')).toBeTruthy();
      expect(transcript.textContent).toContain('7.0 MB · 2 pieces');
      expect(within(transcript).getAllByRole('link', { name: /^bytes / }).map((a) => a.getAttribute('href'))).toEqual([BLOB(KEY_SEG), BLOB(KEY_SEG)]);
      expect(requested).not.toContain(BLOB(KEY_SEG));
      expect(await within(raw).findByText('At the session’s start')).toBeTruthy();
      expect(within(raw).getAllByText('For a sub-agent')).toHaveLength(2);
      expect(errors.mock.calls.flat().some(value => String(value).includes('same key'))).toBe(false);
    } finally { errors.mockRestore(); }
    // Attachments sit under the prompt that carried them; those on prompts the conversation does not list share one group, and untied ones sit last.
    const attachments = within(raw).getByRole('region', { name: 'Attachments' });
    await within(attachments).findByRole('img', { name: 'a screenshot' });
    const groups = within(attachments).getAllByRole('region');
    expect(groups.map((g) => g.getAttribute('aria-label'))).toEqual(['Please rename the project card', 'Other prompts in this session', 'Not placed on a turn']);
    expect(within(groups[0]!).getByRole('link', { name: 'Open the prompt' }).getAttribute('href')).toBe(`/p/x/sessions/s1?turn=${P1}`);
    expect(within(groups[0]!).getByRole('img', { name: 'a screenshot' }).getAttribute('src')).toBe('/api/projects/x/processed/attachment/a1');
    expect(within(groups[2]!).getByText('Download a diagram').getAttribute('href')).toBe('/api/projects/x/processed/attachment/a2');
  });

  it('links an address a session reported only where the server vouches for its host', async () => {
    const reported = (id: string, url: string, linked: boolean) => ({ id, kind: 'pr', artifactId: id, url, linked, reportedAt: NOW });
    server(routes({ '/api/projects/x/sessions/s1/artifacts': () => Response.json({ rows: [
      reported('1931', 'https://github.com/o/r/pull/1931', true), reported('7', 'https://elsewhere.example/7', false),
    ], cursor: null }) }));
    mount('/p/x/sessions/s1?tab=outcomes');
    expect((await screen.findByRole('link', { name: 'https://github.com/o/r/pull/1931' })).getAttribute('href')).toBe('https://github.com/o/r/pull/1931');
    expect(screen.getByText('https://elsewhere.example/7')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'https://elsewhere.example/7' })).toBeNull();
  });

  it('says a hosted server keeps what is deleted for a while, before a session is deleted', async () => {
    server(routes({ '/api/status': () => Response.json({ target: 'cloudflare' }) }));
    mount('/p/x/sessions/s1');
    fireEvent.keyDown(await screen.findByRole('button', { name: 'Session actions' }), { key: 'Enter' });
    fireEvent.click(within(await screen.findByRole('menu')).getByRole('menuitem', { name: 'Delete session' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete this session?' });
    await waitFor(() => expect(dialog.textContent).toContain('The stored data is kept for at least 30 days before removal.'));
    expect(dialog.textContent).not.toMatch(/permanently/i);
  });

  it('explains raw transcript privacy and does not request raw bytes when permission is absent', async () => {
    const viewer = dashboardMe(ADMIN);
    const denied = { ...viewer, permissions: { ...viewer.permissions, raw: { scope: 'none', reason: 'Raw uploads are private to their uploader.' } } };
    const { requested } = server(routes({}, denied));
    mount('/p/x/sessions/s1?raw=transcript');
    expect(await screen.findByText('Raw uploads are private to their uploader.')).toBeTruthy();
    expect(requested.some((path) => path.endsWith('/transcript'))).toBe(false);

    cleanup();
    server(routes({ '/api/projects/x/sessions/s1/transcript': () => Response.json({ error: 'forbidden' }, { status: 403 }) }));
    mount('/p/x/sessions/s1?raw=transcript');
    expect(await screen.findByText('Raw transcripts are private to the member whose machine uploaded them.')).toBeTruthy();
  });
});

describe('stored prompt display regressions', () => {
  it('preserves personal mentions after a leading envelope', () => {
    expect(displayPrompt('<system-reminder>context</system-reminder>Why name <skill> and <task-notification>?', 'claude-code'))
      .toContain('Why name <skill> and <task-notification>?');
  });
});

describe('leading envelope ownership', () => {
  it('keeps unclosed personal markup out of harness chrome', () => {
    const text = '<skill> handling is broken in the parser, please fix it';
    expect(promptDisplay(text, 'claude-code')).toEqual({ text, envelopes: [] });
    expect(displayPrompt(text, 'opencode')).toBe(text);
    expect(promptDisplay('<system-reminder>please fix this', 'claude-code').envelopes).toEqual([]);
  });
  it('keeps command arguments as person text and omits empty chrome', () => {
    const text = '<command-name>/review</command-name><command-args>the parser</command-args>';
    expect(displayPrompt(text, 'claude-code')).toBe('/review the parser');
    expect(promptDisplay(text, 'claude-code')).toEqual({ text: 'the parser', envelopes: [{ label: 'Ran /review', text: '', inlineText: '/review' }] });
    expect(promptDisplay('<command-name>/fork</command-name><command-args></command-args>', 'claude-code')).toEqual({ text: '', envelopes: [{ label: 'Ran /fork', text: '', inlineText: '/fork' }] });
  });
});
