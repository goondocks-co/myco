import { useState } from 'react';
import type { SavedDecision, SavedDecisions } from '@goondocks/myco-shared/decision-contract';
import { DECISION_PROVIDER_WORDS, DECISION_TESTS } from '@goondocks/myco-shared/decision-words';
import { dateTimeWords } from '@goondocks/myco-shared/time-words';
import type { DecisionUse } from '@goondocks/myco-shared/vocabulary';
import { ActionLink, Button, EmptyState, ErrorState, FilterPills, LoadingState, Progress, Select, ShowMore } from '../../../design';
import { useAnswerDecision, useDecisionModels, useDecisions } from '../../../hooks/use-settings';
import { formatCount } from '../../../lib/format';
import { projectPath } from '../../../routes/nav';
import { AdminSection, RowCard } from '../AdminFrame';
import { FIRST_DECISION_MODEL, groupsOf } from './catalogue';
import { DecisionModels } from './DecisionModels';
import { LeafControl } from './LeafControl';
import type { LeafRow } from './wire';

/** Answers before a share of them says something. */
const ENOUGH_ANSWERS = 20;
const GONE = 'A record that is no longer here';
const titleOf = (item: SavedDecision['items'][number]): string => item.title ?? (item.kind === 'card' ? 'A turn in a session' : GONE);
const percent = (likely: number): string => `${Math.round(likely * 100)}%`;
/** What a person is asked of each decision, and what its percentages are of. */
const ASKED: Readonly<Record<DecisionUse, { question: string; likely: string }>> = {
  prompt_notes: { question: 'Is this right?', likely: 'the note helps with this prompt' },
  search_order: { question: 'Is the first result right?', likely: 'the result answers the search' },
  same_lesson: { question: 'Is this right?', likely: 'the two notes say the same thing' },
};
/** What the decision was about, by name. */
const aboutWords = ({ use, about }: SavedDecision): string => about.text ?? (use === 'prompt_notes' ? 'A prompt in a session' : GONE);

/** What one decision did, in a line. */
export function outcomeWords(decision: SavedDecision): string {
  if (decision.use === 'prompt_notes') {
    const given = decision.items.filter((item) => item.attached === true).length, judged = formatCount(decision.items.length, 'note');
    return given === 0 ? `Prompt. ${judged} checked, none given.` : `Prompt. ${judged} checked, ${given} given.`;
  }
  if (decision.use === 'same_lesson') return decision.acted ? 'Saved note. Called a repeat of one already there.' : 'Saved note. Nothing there already said it.';
  return decision.acted ? `Search. Moved a result from place ${decision.items[0]!.was + 1} to first.` : 'Search. Left the first result where it was.';
}

/** What was made and what came of it over the last day, for one decision. */
export function todayWords(use: DecisionUse, today: SavedDecisions['today']): string {
  const { made = 0, acted = 0 } = today.find((row) => row.use === use) ?? {};
  if (use === 'prompt_notes') return made === 0 ? 'No prompt was checked in the last 24 hours.' : `In the last 24 hours: ${formatCount(made, 'prompt')} checked, ${acted} given a note.`;
  if (use === 'search_order') return made === 0 ? 'No search was checked in the last 24 hours.' : `In the last 24 hours: ${formatCount(made, 'search', 'searches')} checked, the first result changed in ${acted}.`;
  return made === 0 ? 'No saved note was checked in the last 24 hours.' : `In the last 24 hours: ${formatCount(made, 'saved note')} checked, ${acted} called a repeat.`;
}

function Decision({ decision }: { decision: SavedDecision }) {
  const [open, setOpen] = useState(false);
  const answer = useAnswerDecision();
  const search = decision.use === 'search_order', about = aboutWords(decision), { session, prompt } = decision.about;
  const { question, likely } = ASKED[decision.use];
  const say = (verdict: 'right' | 'wrong') => answer.mutate({ id: decision.id, verdict: decision.verdict === verdict ? null : verdict, pick: null });
  return (
    <li className="flex flex-col gap-s2 px-s4 py-s4" data-decision={decision.use}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-s4 gap-y-s1">
        <span className="min-w-0 t-body font-medium text-ink [overflow-wrap:anywhere]">{about}</span>
        <span className="t-small text-muted">{dateTimeWords(decision.at)}</span>
      </div>
      <span className="t-small text-muted">{outcomeWords(decision)}</span>
      {session !== undefined && <span className="t-small"><ActionLink to={projectPath(decision.projectId, `/sessions/${encodeURIComponent(session)}${prompt ? `?turn=${encodeURIComponent(prompt)}` : ''}`)}>{prompt ? 'Open the turn →' : 'Open the session →'}</ActionLink></span>}
      <div role="group" aria-label={`${question} ${about}`} className="flex flex-wrap items-center gap-s2">
        <span className="t-small text-ink-2">{question}</span>
        {(['right', 'wrong'] as const).map((verdict) => (
          <Button key={verdict} size="sm" variant={decision.verdict === verdict ? 'primary' : 'secondary'} aria-pressed={decision.verdict === verdict} disabled={answer.isPending} onClick={() => say(verdict)}>
            {verdict === 'right' ? 'Right' : 'Wrong'}
          </Button>
        ))}
        <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide why' : 'Show why'}</Button>
      </div>
      {answer.isError && <p role="alert" className="t-small text-bad">Your answer was not saved. Try again.</p>}
      {search && decision.verdict === 'wrong' && (
        <div className="flex max-w-measure flex-col gap-s1">
          <span className="t-small text-ink-2">Which one should be first?</span>
          <Select label="Which one should be first?" placeholder="Choose a result" value={decision.pick === null ? '' : String(decision.pick)}
            onValueChange={(pick) => answer.mutate({ id: decision.id, verdict: 'wrong', pick: Number(pick) })}
            options={[...decision.items.flatMap((item, place) => (place === 0 ? [] : [{ value: String(place), label: titleOf(item) }])), { value: '-1', label: 'None of these' }]} />
        </div>
      )}
      {open && (
        <div className="flex flex-col gap-s2">
          <ol className="flex flex-col gap-s1 t-small text-ink-2">
            {decision.items.map((item, place) => (
              <li key={`${item.kind} ${item.id} ${item.was}`} className="flex items-baseline justify-between gap-s4">
                <span className="min-w-0 [overflow-wrap:anywhere]">{search ? `${place + 1}. ` : ''}{titleOf(item)}{search && item.was !== place ? ` (was ${item.was + 1})` : ''}{item.attached === true ? ' (given)' : ''}</span>
                <span className="tabular-nums">{percent(item.likely)}</span>
              </li>
            ))}
          </ol>
          <p className="t-small text-muted">The percentage is how likely the model found it that {likely}. Judged by {DECISION_PROVIDER_WORDS[decision.provider].label}, {decision.model}.</p>
        </div>
      )}
    </li>
  );
}

const SHOWN = [{ value: '', label: 'All' }, { value: 'prompt_notes', label: 'Prompts' }, { value: 'search_order', label: 'Searches' }, { value: 'same_lesson', label: 'Saved notes' }] as const;

function Decided() {
  const [use, setUse] = useState<'' | DecisionUse>('');
  const decisions = useDecisions(use === '' ? null : use);
  const rows = decisions.data?.pages.flatMap((page) => page.decisions) ?? [];
  return (
    <AdminSection id="decided" title="What Myco decided" description="Kept for 14 days. The ones you answer are kept as tests until you take the answer back. Both are stored only on this server."
      actions={<FilterPills label="Show" options={SHOWN} value={use} onChange={(value) => setUse(value as '' | DecisionUse)} />}>
      {decisions.isPending ? <LoadingState label="Loading decisions" />
        : decisions.isError ? <ErrorState error={decisions.error} onRetry={() => void decisions.refetch()} />
        : rows.length === 0 ? <EmptyState title="No decisions yet. Each one Myco makes is listed here, with the reason." />
        : <RowCard label="What Myco decided"><ul className="divide-y divide-line">{rows.map((decision) => <Decision key={decision.id} decision={decision} />)}</ul></RowCard>}
      {decisions.hasNextPage && <ShowMore shown={rows.length} noun="decisions" hasMore onMore={() => void decisions.fetchNextPage()} pending={decisions.isFetchingNextPage} />}
    </AdminSection>
  );
}

function Answers({ agreement }: { agreement: SavedDecisions['agreement'] }) {
  const answered = agreement.reduce((sum, row) => sum + row.answered, 0);
  return (
    <AdminSection id="decision-answers" title="What your answers show" description="Your answers never change a note or a search by themselves.">
      <RowCard label="What your answers show">
        {answered < ENOUGH_ANSWERS
          ? <p className="px-s4 py-s4 t-small text-ink-2">{answered} answered so far. After {ENOUGH_ANSWERS}, this shows how often you called each model’s decisions right.</p>
          : agreement.map((row) => (
            <div key={`${row.provider} ${row.model}`} className="flex flex-col gap-s2 px-s4 py-s4">
              <span className="t-small text-ink-2">{DECISION_PROVIDER_WORDS[row.provider].label}, {row.model}: {row.right} of {row.answered} right</span>
              <Progress done={row.right} total={row.answered} label={`Decisions by ${row.model} called right`} />
            </div>
          ))}
      </RowCard>
    </AdminSection>
  );
}

/**
 * Decisions: the small judgments Myco makes with a decision model. What each one is, with its switch, what it did today
 * and how it did when it was tested; every recent one, to call right or wrong; and the models that judge, in order.
 */
export function Decisions({ rows }: { rows: ReadonlyMap<string, LeafRow> }) {
  const state = useDecisionModels();
  const latest = useDecisions(null).data?.pages[0];
  const answering = typeof state.data?.answering === 'string' ? state.data.answering : null;
  const group = groupsOf('decisions')[0]!;
  return (
    <>
      <AdminSection id={group.id} title={group.label} description={group.note}>
        <RowCard label={group.label}>
          {group.leaves.map((field) => {
            const use = field.leaf.slice('decisions.'.length) as DecisionUse;
            return (
              <div key={field.leaf}>
                <LeafControl field={field} row={rows.get(field.leaf)} />
                <div className="flex flex-col gap-s1 px-s4 pb-s4">
                  {latest !== undefined && <p className="t-body text-ink">{todayWords(use, latest.today)}</p>}
                  {answering !== null && <p className="t-small text-muted">{DECISION_TESTS[use][answering]}</p>}
                </div>
              </div>
            );
          })}
        </RowCard>
      </AdminSection>
      <Decided />
      {latest !== undefined && <Answers agreement={latest.agreement} />}
      <DecisionModels first={rows.get(FIRST_DECISION_MODEL)} />
    </>
  );
}
