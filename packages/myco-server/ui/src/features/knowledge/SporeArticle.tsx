import { ActionLink, Breadcrumbs, Card, CopyButton, ErrorState, FactRow, FactsPanel, ItemLink, LoadingState, Markdown, ReadUnavailable, StatusChip, TypeChip } from '../../design';
import { useIsAdmin } from '../../hooks/use-me';
import { useSporeArticle, useSporeNeighbours } from '../../hooks/use-knowledge';
import { useSession } from '../../hooks/use-sessions';
import { useNow } from '../../hooks/use-today';
import { ApiError } from '../../lib/api';
import { cn } from '../../lib/cn';
import { sessionHeadingText } from '../../lib/session-text';
import { NotFound } from '../../pages/NotFound';
import { KNOWLEDGE_SUFFIX, projectPath, runPath } from '../../routes/nav';
import { PageScope, useListHref } from '../../routes/scope';
import type { SporeArticleAnswer } from './wire';
import { useMemberNames } from '../admin/members';
import { AddQuestionFrom } from './SearchQuestionDialog';
import { ErasedNote, SporeErase } from './SporeErase';
import { RetiredNote, SporeStatusControl, useRestoredWords } from './SporeRetirement';
import { dayHeading, DEFAULT_SPORE_STATUS, IMPORTED_AUTHOR_WORDS, RETIRED_SPORE_STATUS, sporeAuthor, sporeDate, sporeHeadline, sporeStateWord, sporeStatusTone, sporeTags, sporeTypeWord } from './words';
import { dateTimeWords, dayWords } from '@goondocks/myco-shared/time-words';
import { CurationUndo } from './CurationUndo';

/** The top of the importance scale a writer assigns on. */
const MAX_IMPORTANCE = 10;

export interface SporeArticleProps {
  projectId: string;
  sporeId: string;
  /** The project's name, or null while the dashboard does not know it. */
  projectName: string | null;
}

/**
 * One spore as an article: its one line as the title, what it says in full at
 * a readable width, and beside it where it came from (the session, the turn,
 * and the run or member that wrote it) and its facts. A replaced spore says so
 * first and names what replaced it; a retired one says who retired it, when and why; a replacement names what it replaced at its foot.
 * An admin retires a current spore, or restores a retired one, beside its status, and may erase any spore's words; an erased one says so first, shows none,
 * and names the records it links to by their type and date, since their own words may repeat what was erased.
 */
export function SporeArticle({ projectId, sporeId, projectName }: SporeArticleProps) {
  const article = useSporeArticle(projectId, sporeId);
  const now = useNow();
  if (article.error instanceof ApiError && article.error.status === 404) return <NotFound />;
  if (article.data === undefined) {
    if (article.isPending) return <LoadingState shape="reading" label="Loading the spore" />;
    return <ErrorState error={article.error} onRetry={() => void article.refetch()} />;
  }
  return <Article answer={article.data} projectId={projectId} projectName={projectName ?? 'A project'} now={now} />;
}

function Article({ answer, projectId, projectName, now }: { answer: SporeArticleAnswer; projectId: string; projectName: string; now: number }) {
  const { spore, supersededBy, supersedes, resolution } = answer;
  const admin = useIsAdmin();
  const restored = useRestoredWords(resolution, now);
  const headline = sporeHeadline(spore, now);
  const date = sporeDate(spore);
  const tags = sporeTags(spore.tags);
  const context = spore.context?.trim() ?? '';
  const erased = spore.erasedAt != null;
  const current = spore.status === DEFAULT_SPORE_STATUS;
  const retired = spore.status === RETIRED_SPORE_STATUS;
  const replacedBy = supersededBy;
  const listHref = useListHref();
  return (
    <article data-spore-article="" className="flex w-full flex-col gap-s5">
      <div className="flex flex-wrap items-center justify-between gap-s3">
        <Breadcrumbs items={[{ label: 'Knowledge', to: listHref(KNOWLEDGE_SUFFIX) }, { label: 'Spores', to: listHref(KNOWLEDGE_SUFFIX) }, { label: projectName, to: projectPath(projectId) }]} />
        <PageScope />
      </div>

      <div className="grid items-start gap-s6 lg:grid-reading lg:gap-x-s10">
        <div className="flex min-w-0 max-w-measure flex-col gap-s5">
          {replacedBy.length > 0 && <Replaced projectId={projectId} ids={replacedBy} now={now} unnamed={erased} />}
          <ErasedNote spore={spore} now={now} />
          {retired && !erased && <RetiredNote change={resolution} now={now} />}
          <header className="flex flex-col gap-s3">
            <p className="flex flex-wrap items-center gap-x-s2 gap-y-s1 t-small text-muted">
              <TypeChip>{sporeTypeWord(spore.observationType)}</TypeChip>
              {!current && <StatusChip tone={sporeStatusTone(spore.status)} data-spore-status="">{sporeStateWord(spore)}</StatusChip>}
              <span>{date.label} <time dateTime={new Date(date.at).toISOString()}>{dayHeading(date.at, now)}</time></span>
              {admin && <span className="ml-auto flex gap-s2">{!erased && <><CurationUndo projectId={projectId} sporeId={spore.id}/><SporeStatusControl projectId={projectId} answer={answer} /></>}<SporeErase projectId={projectId} spore={spore} /></span>}
            </p>
            <h1 className={cn('t-headline', headline.lined ? 'text-ink' : 'text-ink-2')} data-spore-title="">{headline.text}</h1>
          </header>
          {!erased && (
            <section aria-label="What it says" data-spore-body="">
              <Markdown content={spore.content} />
            </section>
          )}
          {current&&resolution?.action==='restore'&&resolution.reason!==null&&<p role="note" className="t-small text-muted">{resolution.reason}</p>}
          {context !== '' && (
            <section aria-labelledby="spore-context" className="flex flex-col gap-s2 border-l-2 border-line-strong pl-s4" data-spore-context="">
              <h2 id="spore-context" className="t-h3 text-ink">Context</h2>
              <Markdown content={context} />
            </section>
          )}
          {tags.length > 0 && (
            <ul aria-label="Tags" className="flex flex-wrap gap-s2">
              {tags.map((tag) => <li key={tag}><TypeChip>{tag}</TypeChip></li>)}
            </ul>
          )}
          {supersedes.length > 0 && (
            <section aria-labelledby="spore-lineage" className="flex flex-col gap-s3 border-t border-line pt-s5" data-spore-lineage="">
              <h2 id="spore-lineage" className="t-h3 text-ink">What it replaced</h2>
              <Neighbours projectId={projectId} ids={supersedes} label="What it replaced" now={now} unnamed={erased} />
            </section>
          )}
        </div>

        <aside aria-label="About this spore" className="flex min-w-0 flex-col gap-s4">
          <Origin answer={answer} projectId={projectId} now={now} />
          <FactsPanel title="Facts" actions={<CopyButton value={spore.id} label="Copy spore id" variant="secondary" />}>
            <FactRow term="Project">{projectName}</FactRow>
            <FactRow term="Type">{sporeTypeWord(spore.observationType)}</FactRow>
            <FactRow term="Status">{sporeStateWord(spore)}</FactRow>
            <FactRow term="Importance">{spore.importance} of {MAX_IMPORTANCE}</FactRow>
            <FactRow term={date.label}>{dateTimeWords(date.at, now)}</FactRow>
            {spore.updatedAt !== null && spore.updatedAt !== spore.createdAt && <FactRow term="Changed">{dateTimeWords(spore.updatedAt, now)}</FactRow>}
            {current && restored !== null && <FactRow term="Restored">{restored}</FactRow>}
            {spore.filePath !== null && spore.filePath.trim() !== '' && <FactRow term="File" mono>{spore.filePath}</FactRow>}
          </FactsPanel>
          {current && <AddQuestionFrom projectId={projectId} from={{ kind: 'spore', id: spore.id, title: headline.text }} />}
        </aside>
      </div>
    </article>
  );
}


/** A replaced spore says so before anything else, and leads to what replaced it. */
function Replaced({ projectId, ids, now, unnamed }: { projectId: string; ids: readonly string[]; now: number; unnamed: boolean }) {
  return (
    <div role="note" className="flex flex-col gap-s2 rounded-card border border-line bg-warn-bg px-s4 py-s3" data-spore-replaced="">
      <p className="t-small font-medium text-warn">This spore was replaced. Read what replaced it:</p>
      <Neighbours projectId={projectId} ids={ids} label="What replaced it" now={now} unnamed={unnamed} />
    </div>
  );
}

/** The spores on the other side of a replacement, each by its line (or `unnamed`, by its type and date) and linked to its own article. */
function Neighbours({ projectId, ids, label, now, unnamed }: { projectId: string; ids: readonly string[]; label: string; now: number; unnamed: boolean }) {
  const neighbours = useSporeNeighbours(projectId, ids);
  return (
    <div className="flex flex-col gap-s2">
      <ul aria-label={label} className="flex flex-col gap-s2">
        {ids.map((id, i) => {
          const read = neighbours[i];
          const spore = read?.data?.spore;
          return (
            <li key={id} className="flex min-w-0 items-baseline gap-s2 t-small">
              {spore === undefined ? (
                read?.isPending
                  ? <span className="text-muted">Loading…</span>
                  : read?.error instanceof ApiError && read.error.status === 404
                    ? <span className="text-muted">A spore this project no longer holds</span>
                    : <ReadUnavailable label="this spore" onRetry={() => void read?.refetch()} />
              ) : (
                <>
                  <TypeChip>{sporeTypeWord(spore.observationType)}</TypeChip>
                  <ItemLink to={projectPath(projectId, `/spores/${encodeURIComponent(id)}`)} className="text-primary">
                    {sporeHeadline(unnamed ? { ...spore, agentLine: null } : spore, now).text}
                  </ItemLink>
                  <span className="shrink-0 t-meta text-muted">{dayWords(spore.createdAt, now)}</span>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** Where the spore came from: the session it was learned from and what wrote it. */
function Origin({ answer, projectId, now }: { answer: SporeArticleAnswer; projectId: string; now: number }) {
  const { spore } = answer;
  const author = sporeAuthor(spore);
  const nameOf = useMemberNames();
  return (
    <Card className="flex flex-col gap-s3" data-spore-origin="">
      <h2 className="t-h3 text-ink">Where it came from</h2>
      {spore.sessionId === null
        ? <p className="t-small text-muted">Saved outside a session.</p>
        : <FromSession projectId={projectId} sessionId={spore.sessionId} unnamed={spore.erasedAt != null} />}
      {author.kind === 'run' && (
        <p className="flex flex-col gap-s1 t-small text-ink-2" data-spore-author="run">
          {answer.authorTask === null ? 'Myco wrote it in one of its runs.' : `Myco wrote it in a run of ${answer.authorTask}.`}
          <ActionLink to={runPath(projectId, author.runId)}>The run that wrote it →</ActionLink>
        </p>
      )}
      {author.kind === 'member' && (
        <p className="t-small text-ink-2" data-spore-author="member">
          Saved by {nameOf(author.memberId) ?? 'a member'}.
        </p>
      )}
      {author.kind === 'imported' && <p className="t-small text-ink-2" data-spore-author="imported">{IMPORTED_AUTHOR_WORDS}.</p>}
      {author.kind === 'key' && <p className="t-small text-ink-2" data-spore-author="key">Saved with an access key.</p>}
      {spore.sourceCreatedAt !== null && <p className="t-meta text-muted">From a session on {dateTimeWords(spore.sourceCreatedAt, now)}.</p>}
    </Card>
  );
}

function FromSession({ projectId, sessionId, unnamed }: { projectId: string; sessionId: string; unnamed: boolean }) {
  const session = useSession(projectId, sessionId);
  const base = projectPath(projectId, `/sessions/${encodeURIComponent(sessionId)}`);
  if (session.error instanceof ApiError && session.error.status === 404) {
    return <p className="t-small text-muted">Learned from a session this project no longer holds.</p>;
  }
  return (
    <div className="flex flex-col gap-s1" data-spore-session="">
      <span className="t-meta text-muted">Learned from</span>
      {session.data === undefined || unnamed
        ? <span className="t-small text-muted">{session.isPending ? 'Loading the session…' : 'A session'}</span>
        : <span className="t-small font-medium text-ink">{sessionHeadingText(session.data.session)}</span>}
      <span className="flex flex-wrap gap-x-s4 gap-y-s1 t-small">
        <ActionLink to={base}>Open the session →</ActionLink>
      </span>
    </div>
  );
}
