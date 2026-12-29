import { useState } from 'react';
import type { SearchCheckAnswer, SearchCheckQuestion } from '@goondocks/myco-shared/search-check-contract';
import { ActionLink, Button, Card, ConfirmDialog, ItemLink, MoreMenu, ReadState, StatusChip } from '../../design';
import { useIsAdmin } from '../../hooks/use-me';
import { planPagePath } from '../../hooks/use-knowledge';
import { useCheckSearchNow, useRemoveSearchQuestion, useSearchCheck } from '../../hooks/use-search-check';
import { useNow } from '../../hooks/use-today';
import { projectPath, SETTINGS_SECTIONS } from '../../routes/nav';
import { measuredWords, placeWords, resultWords, searchCheckRefusedWords, weekWords } from './search-check-words';
import { SearchQuestionDialog } from './SearchQuestionDialog';

const SEARCH_SETTINGS_PATH = SETTINGS_SECTIONS.find((section) => section.id === 'models')!.to;

/** A project's search check: how many of its questions search answers, then the questions, what search misses first. */
export function SearchCheck({ projectId }: { projectId: string }) {
  const check = useSearchCheck(projectId);
  const [adding, setAdding] = useState<{ question?: string } | null>(null);
  return (
    <div className="flex max-w-reference flex-col gap-s5" data-search-check="">
      <ReadState data={check.data} pending={check.isPending} error={check.error} onRetry={() => void check.refetch()} label="the search check">
        {(answer) => answer.questions.length === 0 ? <NoQuestions onAdd={() => setAdding({})} /> : (
          <>
            <Result projectId={projectId} answer={answer} onAdd={() => setAdding({})} />
            <ul aria-label="Questions" className="flex flex-col gap-s2">
              {answer.questions.map((question) => <Question key={question.id} projectId={projectId} question={question} onPick={() => setAdding({ question: question.question })} />)}
            </ul>
          </>
        )}
      </ReadState>
      {adding !== null && <SearchQuestionDialog projectId={projectId} {...adding} onClose={() => setAdding(null)} />}
    </div>
  );
}

function NoQuestions({ onAdd }: { onAdd: () => void }) {
  return (
    <Card className="flex flex-col items-start gap-s3">
      <h2 className="t-h2 text-ink">No questions yet</h2>
      <p className="max-w-measure t-body text-ink-2">
        Add a question you know the answer to. Myco asks search every day and shows here whether it finds that answer, so you can see when search gets better or worse.
      </p>
      <Button variant="primary" onClick={onAdd}>Add a question</Button>
    </Card>
  );
}

function Result({ projectId, answer, onAdd }: { projectId: string; answer: SearchCheckAnswer; onAdd: () => void }) {
  const now = useNow();
  const checkNow = useCheckSearchNow(projectId);
  const { result, weekAgo, check } = answer;
  const underWay = check.state === 'asked' || check.state === 'running';
  const error = searchCheckRefusedWords(checkNow.error);
  return (
    <Card className="flex flex-col gap-s3" data-search-result="">
      <h2 className="max-w-measure t-h2 text-ink">{result === null ? 'These questions have not been checked yet.' : resultWords(result)}</h2>
      {result !== null && <p className="t-small text-muted">{measuredWords(result, now)}</p>}
      {weekAgo !== null && <p className="t-small text-ink-2" data-search-week="">{weekWords(weekAgo, now)}</p>}
      <CheckState answer={answer} />
      {error !== null && <p role="alert" className="t-small text-bad">{error}</p>}
      <div className="flex flex-wrap gap-s2">
        <Button variant="primary" onClick={onAdd}>Add a question</Button>
        <Button onClick={() => checkNow.mutate(undefined)} pending={checkNow.isPending || underWay}>{underWay ? 'Checking' : 'Check now'}</Button>
      </div>
    </Card>
  );
}

/** What the check is doing, where it is doing anything. */
function CheckState({ answer: { check, questions } }: { answer: SearchCheckAnswer }) {
  const admin = useIsAdmin();
  if (check.state === 'running') return <p role="status" className="t-small text-ink-2">{check.done} of {questions.length} checked so far.</p>;
  if (check.state === 'asked') return <p role="status" className="t-small text-ink-2">The check starts in a moment.</p>;
  if (check.state !== 'waiting') return null;
  return (
    <div role="status" className="flex flex-col gap-s1 t-small text-ink-2">
      <p>The check is waiting, because this project can’t be searched by meaning right now. It goes on by itself once it can.</p>
      {admin
        ? <ActionLink to={SEARCH_SETTINGS_PATH}>See how search is set up →</ActionLink>
        : <p className="text-muted">If it stays this way, ask an administrator to look at Titles and search in Settings.</p>}
    </div>
  );
}

function Question({ projectId, question, onPick }: { projectId: string; question: SearchCheckQuestion; onPick: () => void }) {
  const [removing, setRemoving] = useState(false);
  const remove = useRemoveSearchQuestion(projectId);
  const { answer } = question, place = placeWords(question);
  return (
    <li className="flex items-start gap-s3 rounded-card border border-line bg-surface-1 px-s4 py-s3" data-search-row={question.standing}>
      <div className="flex min-w-0 flex-1 flex-col gap-s1">
        <p className="t-body font-medium text-ink break-words">{question.question}</p>
        {answer === null
          ? <p className="t-small text-muted">What answered it was retired, erased or finished, or its section was renamed. Pick another answer or remove the question.</p>
          : (
            <div className="flex min-w-0 flex-col">
              <span className="t-meta text-muted">{question.standing === 'missed' ? 'Should have found' : 'Should find'}</span>
              <ItemLink to={answer.kind === 'plan' ? planPagePath(projectId, { planKey: answer.id }) : projectPath(projectId, `/spores/${encodeURIComponent(answer.id)}`)} className="t-small text-primary">
                {answer.section === null || answer.section === answer.title ? answer.title : `${answer.title} / ${answer.section}`}
              </ItemLink>
            </div>
          )}
        <span className="flex flex-wrap items-center gap-s2">
          <StatusChip tone={place.tone}>{place.text}</StatusChip>
          {answer === null && <Button size="sm" onClick={onPick}>Pick another answer</Button>}
        </span>
      </div>
      <MoreMenu label={`More for “${question.question}”`} items={[
        ...(answer === null ? [] : [{ label: 'Pick another answer', onSelect: onPick }]),
        { label: 'Remove question', tone: 'danger' as const, onSelect: () => setRemoving(true) },
      ]} />
      <ConfirmDialog
        open={removing} onOpenChange={(open) => { setRemoving(open); if (!open) remove.reset(); }}
        title="Remove this question?" description="Myco stops asking it. The spore or plan that answers it stays as it is."
        confirmLabel="Remove question" pending={remove.isPending} error={searchCheckRefusedWords(remove.error)}
        onConfirm={() => remove.mutate(question.id, { onSuccess: () => setRemoving(false) })}
      />
    </li>
  );
}
