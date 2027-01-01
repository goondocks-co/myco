import { countEvidence, failedToolWords, fileEditWords } from './evidence';
import { useEffect, useRef, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ANY, Breadcrumbs, ReadState, COMPACT_QUERY, CountButton, ErrorState, LoadingState, StatusChip, Tabs, TabsContent, TabsList, TabsTrigger, type SelectOption,
} from '../../design';
import { invalidateSessionReads } from '../../hooks/session-reads';
import { planPagePath } from '../../hooks/use-knowledge';
import { PLAN_COLUMNS, planStatusWord, planTitle, progressWords, SPORE_TYPES, sporeStateWord, sporeTypePlural } from '../knowledge/words';
import { useSporePages } from '../../hooks/use-intelligence';
import { SEARCH_MIN_CHARS, useSearchPages } from '../../hooks/use-search';
import { useMe } from '../../hooks/use-me';
import { useMediaQuery } from '../../hooks/use-media-query';
import { useIsAdmin } from '../../hooks/use-me';
import { usedTools } from '@goondocks/myco-shared/activity/words';
import { untitledWords, useSession, useSessionChildren, type TurnFilter } from '../../hooks/use-sessions';
import type { SessionPlanRow, SessionResponse, SessionRow } from './wire';
import { useDeclaredPlugins } from '../../hooks/use-plugins';
import { useNow } from '../../hooks/use-today';
import { ApiError } from '../../lib/api';
import { sessionHeading, UNTITLED_SESSION_LABEL } from '../../lib/session-text';
import { NotFound } from '../../pages/NotFound';
import { projectPath, SESSIONS_SUFFIX } from '../../routes/nav';
import { PageScope, useListHref } from '../../routes/scope';
import { isLive, sessionState } from '../../lib/session-state';
import { SessionStateMark } from './SessionStateMark';
import { dayHeading } from '../today/words';
import { SessionAbout } from './About';
import { Conversation, TURN_FILTER_KEY, TURN_ORDER_KEY } from './Conversation';
import { FILE_KIND_KEY, SessionFiles } from './Files';
import { isRawSection } from './RawData';
import { SessionActions } from './SessionActions';
import { EVENT_TYPE_KEY, SessionEventList, useSessionEventFilters, type SessionEventRow } from './SessionEventList';
import { SessionOutcomes } from './Outcomes';
import { ACTIVITY_FILTER_KEYS, SessionActivity } from './Activity';
import { SessionFamilyTab, StartedByLine } from './Family';
import { agentName, INCOMPLETE_REPLY_NOTICE, promptAuthor, setAsideSentence, sporeLine, sporeTypeWord, spanWords } from './words';

const TABS = ['conversation', 'activity', 'outcomes', 'spores', 'plans', 'files', 'family'] as const;
type Tab = (typeof TABS)[number];

/** The URL key that holds the About panel open. */
const ABOUT_KEY = 'about';

const SPORE_TYPE_OPTIONS: readonly SelectOption[] = [
  { value: ANY, label: 'Every type' },
  ...SPORE_TYPES.map((type) => ({ value: type, label: sporeTypePlural(type) })),
];

const PLAN_STATUS_OPTIONS: readonly SelectOption[] = [
  { value: ANY, label: 'Every status' },
  ...PLAN_COLUMNS.map((status) => ({ value: status, label: planStatusWord(status) })),
];

export interface SessionPageProps {
  projectId: string;
  sessionId: string;
  /** The project's name, or null while the dashboard does not know it. */
  projectName: string | null;
}

/**
 * One session as a reading page: its title, summary and counts first, then its
 * tabs, with the conversation as an outline beside one open turn. The facts, what
 * came of the session and the raw data it was captured from sit in a panel.
 */
export function SessionPage({ projectId, sessionId, projectName }: SessionPageProps) {
  const detail = useSession(projectId, sessionId);
  const admin = useIsAdmin();
  const navigate = useNavigate();
  const listHref = useListHref();
  const now = useNow();
  if (detail.error instanceof ApiError && detail.error.status === 404) return <NotFound />;
  if (detail.data === undefined) {
    if (detail.isPending) return <LoadingState shape="reading" label="Loading the session" />;
    return <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />;
  }
  const { deletion } = detail.data;
  return (
    <ReadState data={detail.data} pending={detail.isPending} error={detail.error} onRetry={() => void detail.refetch()} label="session">{() => <Reading
      answer={detail.data}
      projectId={projectId}
      projectName={projectName}
      now={now}
      actions={admin || deletion?.by === 'you' ? <SessionActions projectId={projectId} session={detail.data.session} admin={admin}
        contents={deletion?.by === 'you' ? deletion.contents : null} onDeleted={() => navigate(listHref(SESSIONS_SUFFIX), { replace: true })} /> : null}
    />}</ReadState>
  );
}

/** Session reads follow newly received capture and newly published document content. */
function useFollowLive(projectId: string, session: SessionRow) {
  const client = useQueryClient();
  const heard = `${session.lastReceivedAt}:${session.publishedRevision ?? 0}`;
  const seen = useRef(heard);
  useEffect(() => {
    if (seen.current === heard) return;
    seen.current = heard;
    void invalidateSessionReads(client, projectId, session.sessionId);
  }, [client, projectId, session.sessionId, heard]);
}

function Reading({ answer, projectId, projectName, now, actions }: { answer: SessionResponse; projectId: string; projectName: string | null; now: number; actions: ReactNode }) {
  const plugins = useDeclaredPlugins();
  const { session, counts, outcome } = answer;
  const [params, setParams] = useSearchParams();
  const compact = useMediaQuery(COMPACT_QUERY);
  const requested = params.get('tab');
  const tab: Tab = (TABS as readonly string[]).includes(requested ?? '') ? requested as Tab : 'conversation';
  const setTab = (next: string) => {
    const copy = new URLSearchParams(params);
    if (next === 'conversation') copy.delete('tab'); else copy.set('tab', next);
    // A filter belongs to the list it was set on, never to the tab opened next.
    for (const key of ['raw', 'q', TURN_FILTER_KEY, TURN_ORDER_KEY, FILE_KIND_KEY, EVENT_TYPE_KEY, ...ACTIVITY_FILTER_KEYS]) copy.delete(key);
    setParams(copy, { replace: true });
  };
  /** A count that opens its view: the outline under a filter. */
  const openFilter = (filter: TurnFilter) => {
    const copy = new URLSearchParams(params);
    for (const key of ['tab', 'q', 'raw', ABOUT_KEY, FILE_KIND_KEY, EVENT_TYPE_KEY]) copy.delete(key);
    copy.set(TURN_FILTER_KEY, filter);
    setParams(copy);
  };
  const raw = params.get('raw');
  const rawSection = isRawSection(raw) ? raw : null;
  const aboutOpen = params.get(ABOUT_KEY) !== null || rawSection !== null;
  const setAbout = (open: boolean) => {
    const copy = new URLSearchParams(params);
    copy.delete('raw');
    if (open) copy.set(ABOUT_KEY, '1'); else copy.delete(ABOUT_KEY);
    setParams(copy, { replace: true });
  };
  const live = isLive(session, now);
  const heading = sessionHeading(session);
  const started = session.startedAt ?? session.firstReceivedAt;
  const name = projectName ?? 'A project';
  const agent = agentName(session.agent);
  const author = promptAuthor(session, useMe().data?.member?.id ?? null);
  const failures = failedToolWords(answer, agent);
  const listHref = useListHref();
  const setAside = setAsideSentence(answer.setAside);
  useFollowLive(projectId, session);
  const content: Record<Tab, ReactNode> = {
    conversation: <Conversation learningAgedOut={answer.learningAgedOutAt != null} summariesWait={answer.summariesWait ?? null} projectId={projectId} sessionId={session.sessionId} agent={session.agent} contexts={answer.turnContexts} toolsWithTurns={counts.toolsWithTurns} turnsTotal={answer.turns} typedTotal={answer.personTurns} author={author} now={now} />,
    activity: <SessionActivity projectId={projectId} sessionId={session.sessionId} now={now} />,
    outcomes: <SessionOutcomes projectId={projectId} sessionId={session.sessionId} now={now} />,
    spores: <SessionSpores projectId={projectId} sessionId={session.sessionId} now={now} />,
    plans: <SessionPlans projectId={projectId} sessionId={session.sessionId} now={now} />,
    files: <SessionFiles fileEdits={answer.fileEdits} agent={agent} projectId={projectId} sessionId={session.sessionId} />,
    family: <SessionFamilyTab projectId={projectId} sessionId={session.sessionId} now={now} />,
  };
  // A narrow screen gives an open turn the whole page, with its own way back.
  const turnOnly = compact && tab === 'conversation' && params.get('turn') !== null;
  const panel = <TabsContent key={tab} value={tab}>{content[tab]}</TabsContent>;

  return (
    <article data-session-page="" className="flex w-full flex-col gap-s5">
      {!turnOnly && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-s3">
            <Breadcrumbs items={[{ label: 'Sessions', to: listHref(SESSIONS_SUFFIX) }, { label: name, to: projectPath(projectId, SESSIONS_SUFFIX) }]} />
            <span className="flex items-center gap-s2">
              {actions}
              <PageScope />
            </span>
          </div>
          <header className="flex min-w-0 max-w-lead flex-col gap-s3">
            <h1 className="t-display text-ink" data-session-title="">
              {heading.titled ? heading.title : (
                <>
                  {heading.firstPrompt !== null && <StatusChip className="mr-s2 align-middle">Untitled</StatusChip>}
                  <span className={heading.firstPrompt === null ? 'text-muted' : undefined}>{heading.firstPrompt ?? UNTITLED_SESSION_LABEL}</span>
                </>
              )}
            </h1>
            <p className="flex flex-wrap items-center gap-x-s2 gap-y-s1 t-small text-muted">
              <SessionStateMark state={sessionState(session, now)} now={now} />
              <span className="font-medium text-ink-2">{name}</span>
              <Sep />
              <span>{agentName(session.agent)}</span>
              <Sep />
              <time dateTime={new Date(started).toISOString()}>{dayHeading(started, now)}</time>
              {session.endedAt !== null && session.startedAt !== null && <><Sep /><span>{spanWords(session.endedAt - session.startedAt)}</span></>}
              {session.branch !== null && <><Sep /><span className="t-mono">{session.branch}</span></>}
            </p>
            {/* Said once: not again under an untitled heading that already reads "Launched by …". */}
            {session.startedBy !== null && (session.title ?? '').trim() !== '' && <StartedByLine projectId={projectId} sessionId={session.sessionId} />}
            <Summary session={session} untitled={untitledWords(answer)} live={live} />
            {setAside !== null && <p className="t-small text-muted">{setAside}</p>}
            {answer.deletion?.by === 'administrator' && <p className="t-small text-muted" data-delete-note="">Only an admin can delete this session, because somebody else may have a part in it.</p>}
            <div className="flex flex-wrap gap-s2" data-session-counts="">
              <CountButton value={answer.turns} onClick={() => openFilter('all')}>{answer.turns === 1 ? 'turn' : 'turns'}</CountButton>
              <CountButton value={answer.personTurns} onClick={() => openFilter('you')}>from {author}</CountButton>
              <CountButton>{countEvidence(answer, 'toolCalls', 'tool call', undefined, agent)}</CountButton>
              <CountButton tone={counts.failedTools > 0 ? 'bad' : undefined} value={failures.value} onClick={() => openFilter('failed')}>{failures.label}</CountButton>
              {usedTools(plugins, counts.toolsUsed).map(({ tool, name, count: uses }) => <CountButton key={tool} onClick={() => openFilter(tool)}><span data-tool={tool}>{name} <strong className="font-semibold tabular-nums text-primary">{uses.toLocaleString()}</strong></span></CountButton>)}
              {answer.visibility.mycoCalls !== 'recorded' && <CountButton>{countEvidence(answer, 'mycoCalls', 'Myco call', undefined, agent)}</CountButton>}
              <CountButton onClick={() => setTab('files')}>{fileEditWords(answer.fileEdits, agent)}</CountButton>
              <CountButton onClick={() => setAbout(true)}>About this session</CountButton>
            </div>
          </header>
        </>
      )}
      <Tabs value={tab} onValueChange={setTab}>
        {!turnOnly && (
          <TabsList aria-label="What the session holds">
            <TabsTrigger value="conversation">Conversation</TabsTrigger>
            <TabsTrigger value="activity">Agent activity</TabsTrigger>
            <TabsTrigger value="outcomes">Outcomes</TabsTrigger>
            <TabsTrigger value="spores" count={outcome.spores.total > 0 ? outcome.spores.total : undefined}>Spores</TabsTrigger>
            <TabsTrigger value="plans" count={counts.plans > 0 ? counts.plans : undefined}>Plans</TabsTrigger>
            <TabsTrigger value="files">Files</TabsTrigger>
            <TabsTrigger value="family">Family</TabsTrigger>
          </TabsList>
        )}
        {tab === 'conversation' && session.replyUnfinished && <p role="status" className="t-small text-muted">{INCOMPLETE_REPLY_NOTICE}</p>}
        {panel}
      </Tabs>
      {aboutOpen && <SessionAbout open onClose={() => setAbout(false)} answer={answer} projectId={projectId} projectName={name} now={now} live={live} rawSection={rawSection} />}
    </article>
  );
}

function Sep() {
  return <span aria-hidden>·</span>;
}


/** The summary as the page's lead, or why there is none yet. */
function Summary({ session, untitled, live }: { session: SessionRow; untitled: string | null; live: boolean }) {
  const summary = session.summary?.trim() ?? '';
  if (summary !== '') return <p className="whitespace-pre-line t-body text-ink-2" data-summary="">{summary}</p>;
  if (untitled !== null) return <p className="t-small text-muted" data-summary-missing="">{untitled}</p>;
  return (
    <p className="t-small text-muted" data-summary-missing="">
      {live || session.endedAt === null ? 'Myco writes a summary once the session ends.' : 'No summary yet.'}
    </p>
  );
}

/**
 * What a search box over one of the session's lists finds: the best matches of that kind in this session, narrowed by
 * the list's own filter (a spore's type, a plan's status), as the list's rows, a page at a time. A search ranks and
 * never counts, so it has no total.
 */
function useSessionSearch(projectId: string, sessionId: string, type: 'spore' | 'plan', q: string, narrowed: { observationType?: string; status?: string }) {
  const enabled = q.length >= SEARCH_MIN_CHARS;
  const search = useSearchPages({ projectId }, { query: q, type, sessionId, since: '', observationType: narrowed.observationType ?? '', status: narrowed.status ?? 'all' }, enabled);
  const rows = search.hits.map((hit): SessionEventRow => ({
    key: hit.id,
    at: hit.created_at,
    kind: type === 'spore' ? sporeTypeWord(hit.observation_type ?? 'spore') : 'Plan',
    title: hit.title,
    detail: hit.preview === '' || hit.preview === hit.title ? undefined : hit.preview,
    to: type === 'spore' ? projectPath(projectId, `/spores/${encodeURIComponent(hit.id)}`) : planPagePath(projectId, { planKey: hit.id }),
  }));
  return {
    searching: q !== '',
    read: { rows: enabled ? rows : [], isPending: enabled && search.isPending, error: search.error, retry: search.retry, hasMore: enabled && search.hasMore, isFetchingMore: search.isFetchingMore, more: search.more },
  };
}

/** Every spore this session produced, whatever its status: a spore another has since replaced still came out of this one. */
function SessionSpores({ projectId, sessionId, now }: { projectId: string; sessionId: string; now: number }) {
  const filters = useSessionEventFilters();
  const spores = useSporePages(projectId, { session: sessionId, ...(filters.type === null ? {} : { type: filters.type }) });
  const search = useSessionSearch(projectId, sessionId, 'spore', filters.q, filters.type === null ? {} : { observationType: filters.type });
  const rows = spores.rows.map((spore): SessionEventRow => ({
    key: spore.id,
    at: spore.createdAt,
    kind: sporeTypeWord(spore.observationType),
    title: sporeLine({ agentLine: spore.agentLine ?? null, content: spore.content }) || 'An erased spore',
    detail: sporeStateWord(spore),
    to: projectPath(projectId, `/spores/${encodeURIComponent(spore.id)}`),
  }));
  return (
    <SessionEventList
      filter={{ filters, searchLabel: 'Search spores', placeholder: 'Search what the spores say', typeLabel: 'Type', typeOptions: SPORE_TYPE_OPTIONS }}
      read={search.searching ? search.read : { ...spores, rows }}
      noun="spores"
      emptyTitle="No spores were saved from this session yet."
      emptyFilteredTitle={search.searching && filters.q.length < SEARCH_MIN_CHARS ? `Type at least ${SEARCH_MIN_CHARS} characters to search.` : undefined}
      loadingLabel="Loading the spores"
      now={now}
    />
  );
}

/** The session's plans, each leading to its own page. */
function SessionPlans({ projectId, sessionId, now }: { projectId: string; sessionId: string; now: number }) {
  const filters = useSessionEventFilters();
  const plans = useSessionChildren<SessionPlanRow>(projectId, sessionId, 'plans', filters.type === null ? {} : { status: filters.type });
  const search = useSessionSearch(projectId, sessionId, 'plan', filters.q, filters.type === null ? {} : { status: filters.type });
  const rows = plans.rows.map((plan): SessionEventRow => ({
    key: plan.planKey,
    at: plan.updatedAt,
    kind: planStatusWord(plan.status),
    title: planTitle(plan),
    detail: [progressWords(plan.progress), plan.originPath].filter((part) => part !== null).join(' · ') || undefined,
    to: planPagePath(projectId, { planKey: plan.planKey }),
  }));
  return (
    <SessionEventList
      filter={{ filters, searchLabel: 'Search plans', placeholder: 'Search what the plans say', typeLabel: 'Status', typeOptions: PLAN_STATUS_OPTIONS }}
      read={search.searching ? search.read : { ...plans, rows }}
      emptyFilteredTitle={search.searching && filters.q.length < SEARCH_MIN_CHARS ? `Type at least ${SEARCH_MIN_CHARS} characters to search.` : undefined}
      noun="plans"
      emptyTitle="No plans were captured in this session."
      loadingLabel="Loading the plans"
      now={now}
    />
  );
}
