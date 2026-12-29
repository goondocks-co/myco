import { useEffect, useId, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { SEARCH_QUERY_MAX_CHARS } from '@goondocks/myco-shared/search-types';
import { Button, Choice, ChoiceGroup, Dialog, DialogCancel, DialogContent, DialogFooter, Input, SearchInput, Select } from '../../design';
import { useAddSearchQuestion, usePlanSections, useSearchCheck, type NamedAnswer } from '../../hooks/use-search-check';
import { SEARCH_DEBOUNCE_MS, SEARCH_MIN_CHARS, searchQuery, type SearchResult } from '../../hooks/use-search';
import { hitWords } from '../search/hit-words';
import { nowWords, searchCheckRefusedWords } from './search-check-words';

/** A search as anyone makes it: every kind, the server's own order. */
const EVERYTHING = { type: 'all', since: '', observationType: '' };

/** An answer picked in the dialog, with its words, so it stays in sight when the results change under it. */
type Picked = NamedAnswer & { title: string };
const answerOf = (hit: SearchResult): NamedAnswer => ({ kind: hit.type === 'plan' ? 'plan' : 'spore', id: hit.id, section: hit.section?.heading ?? null });
const same = (a: NamedAnswer | null, b: NamedAnswer | null) => a !== null && b !== null && a.kind === b.kind && a.id === b.id && a.section === b.section;

/** What the project's search answers to `text` now, spores and plan sections alone, once the typing pauses. */
function useAnswers(projectId: string, text: string) {
  const [asked, setAsked] = useState(text.trim());
  useEffect(() => {
    const handle = setTimeout(() => setAsked(text.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(handle);
  }, [text]);
  const read = useQuery(searchQuery({ projectId }, { ...EVERYTHING, query: asked }));
  const ready = asked === text.trim() && asked.length >= SEARCH_MIN_CHARS;
  return { ready, failed: ready && read.isError, retry: () => void read.refetch(), hits: ready ? read.data?.hits.filter((hit) => hit.type === 'spore' || hit.type === 'plan') : undefined };
}
type Answers = ReturnType<typeof useAnswers>;

export interface SearchQuestionDialogProps {
  projectId: string;
  onClose: () => void;
  /** A kept question being given another answer: it stays as it is. */
  question?: string;
  /** The note or plan the question is added from. */
  from?: { kind: 'spore' | 'plan'; id: string; title: string };
}

/**
 * Adds a question search should answer. The person types it, sees what search answers now and picks the right result, or
 * looks for it with other words while the question stays as typed. From a note's or plan's own page the answer is already named.
 */
export function SearchQuestionDialog({ projectId, onClose, question: kept, from }: SearchQuestionDialogProps) {
  const id = useId();
  const [question, setQuestion] = useState(kept ?? '');
  const [picked, setPicked] = useState<Picked | null>(from?.kind === 'spore' ? { kind: 'spore', id: from.id, section: null, title: from.title } : null);
  const add = useAddSearchQuestion(projectId);
  const check = useSearchCheck(projectId);
  const answers = useAnswers(projectId, question);
  const text = question.trim();
  const already = kept === undefined && text !== '' && check.data?.questions.some((row) => row.question === text) === true;
  const save = () => {
    if (picked === null || text === '' || add.isPending) return;
    add.mutate({ question: text, answer: { kind: picked.kind, id: picked.id, section: picked.section } }, { onSuccess: onClose });
  };
  const error = searchCheckRefusedWords(add.error);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        className="max-w-[640px]"
        title={kept !== undefined ? 'Pick another answer' : from === undefined ? 'Add a question' : 'Add a question this should answer'}
        description={kept !== undefined ? 'The question stays as it is. Pick what should answer it now.' : 'Myco asks search this question once a day and shows where its answer comes.'}
        data-search-question=""
      >
        {kept !== undefined ? <p className="t-body font-medium text-ink break-words">{kept}</p> : (
          <div className="flex flex-col gap-s1">
            <label htmlFor={id} className="t-small text-muted">The question, as you would ask it</label>
            <Input id={id} value={question} maxLength={SEARCH_QUERY_MAX_CHARS} onChange={(event) => { setQuestion(event.target.value); add.reset(); }} autoComplete="off" />
            {already && <p className="t-small text-muted">This question is already here. Saving it gives it the answer you pick now.</p>}
          </div>
        )}
        {from === undefined
          ? <PickAnswer projectId={projectId} answers={answers} typed={text} picked={picked} onPick={setPicked} />
          : <NamedFrom projectId={projectId} from={from} answers={answers} picked={picked} onPick={setPicked} />}
        {from === undefined && picked !== null && <p className="t-small text-ink-2 break-words" data-search-picked=""><span className="text-muted">Answer picked: </span>{picked.title}</p>}
        {error !== null && <p role="alert" className="t-small text-bad">{error}</p>}
        <DialogFooter busy={add.isPending}>
          <DialogCancel />
          <Button variant="primary" onClick={save} pending={add.isPending} disabled={picked === null || text === ''}>{kept === undefined ? 'Add question' : 'Save answer'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** The results of the question itself, and of other words where the right one is not among them. */
function PickAnswer({ projectId, answers, typed, picked, onPick }: { projectId: string; answers: Answers; typed: string; picked: Picked | null; onPick: (answer: Picked) => void }) {
  const [other, setOther] = useState<string | null>(null);
  const found = useAnswers(projectId, other ?? '');
  if (typed.length < SEARCH_MIN_CHARS) return null;
  return (
    <div className="flex flex-col gap-s3">
      {other === null ? (
        <>
          <Results placed legend="What search answers now. Pick the right one" answers={answers} picked={picked} onPick={onPick} empty="Search finds no spore or plan for this question." />
          <Button variant="ghost" size="sm" className="-ml-s3 self-start" onClick={() => setOther('')}>The right one is not here</Button>
        </>
      ) : (
        <>
          <SearchInput autoFocus label="Find the answer with other words" value={other} onChange={(event) => setOther(event.target.value)} />
          <p className="t-small text-muted">These words only find the answer. The question stays as you typed it.</p>
          {other.trim().length >= SEARCH_MIN_CHARS && <Results legend="Pick the right answer" answers={found} picked={picked} onPick={onPick} empty="No spore or plan matches these words. Try others." />}
          <Button variant="ghost" size="sm" className="-ml-s3 self-start" onClick={() => setOther(null)}>Back to what the question finds</Button>
        </>
      )}
    </div>
  );
}

function Results({ placed = false, legend, answers, picked, onPick, empty }: { placed?: boolean; legend: string; answers: Answers; picked: Picked | null; onPick: (answer: Picked) => void; empty: string }) {
  const name = useId();
  if (answers.failed) return <Said alert>Search failed. <Button size="sm" onClick={answers.retry}>Try again</Button></Said>;
  if (answers.hits === undefined) return <Said>Searching…</Said>;
  if (answers.hits.length === 0) return <Said>{empty}</Said>;
  return (
    <div className="flex flex-col gap-s2">
      <p aria-hidden className="t-small text-muted">{legend}</p>
      <div className="max-h-[320px] overflow-y-auto p-[2px]" data-search-answers="">
        <ChoiceGroup legend={legend}>
          {answers.hits.map((hit, index) => {
            const answer = answerOf(hit), { headline, detail, chip } = hitWords(hit);
            return (
              <Choice key={`${hit.type}:${hit.section?.id ?? hit.id}`} name={name} value={String(index + 1)} title={headline}
                detail={[placed && `Result ${index + 1}`, chip ?? 'Plan', detail].filter(Boolean).join(' · ')} picked={same(picked, answer)} onPick={() => onPick({ ...answer, title: headline })} />
            );
          })}
        </ChoiceGroup>
      </div>
    </div>
  );
}

const Said = ({ alert = false, children }: { alert?: boolean; children: ReactNode }) =>
  <p role={alert ? 'alert' : 'status'} className="flex flex-wrap items-center gap-s2 t-small text-muted">{children}</p>;

/** The note or plan the question is added from, with the section to pick where the plan has any, and where search lists it now. */
function NamedFrom({ projectId, from, answers, picked, onPick }: { projectId: string; from: { kind: 'spore' | 'plan'; id: string; title: string }; answers: Answers; picked: Picked | null; onPick: (answer: Picked) => void }) {
  const sections = usePlanSections(projectId, from.id, from.kind === 'plan');
  const headings = sections.data?.filter(Boolean);
  // A plan search finds whole, or in one section, leaves nothing to pick.
  const only = headings === undefined || headings.length > 1 ? undefined : headings[0] ?? null;
  useEffect(() => { if (only !== undefined) onPick({ kind: 'plan', id: from.id, section: only, title: from.title }); }, [only, from.id, from.title, onPick]);
  const at = answers.hits?.findIndex((hit) => same(picked, answerOf(hit)));
  return (
    <div className="flex flex-col gap-s2">
      <p className="t-small text-muted">What should answer it</p>
      <p className="t-body font-medium text-ink break-words">{from.title}</p>
      {sections.isError && <Said alert>Couldn’t read the plan’s sections. <Button size="sm" onClick={() => void sections.refetch()}>Try again</Button></Said>}
      {headings !== undefined && headings.length > 1 && (
        <Select label="Section" placeholder="Pick the section that answers it" value={picked?.section ?? ''} onValueChange={(section) => onPick({ kind: 'plan', id: from.id, section, title: from.title })}
          options={headings.map((heading) => ({ value: heading, label: heading }))} />
      )}
      {picked !== null && at !== undefined && <p role="status" className="t-small text-muted">{nowWords(at === -1 ? null : at + 1)}</p>}
    </div>
  );
}

/** The way to add a question from a note's or plan's own page. */
export function AddQuestionFrom({ projectId, from }: { projectId: string; from: NonNullable<SearchQuestionDialogProps['from']> }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="sm" className="self-start" onClick={() => setOpen(true)}>Add a question it should answer</Button>
      {open && <SearchQuestionDialog projectId={projectId} from={from} onClose={() => setOpen(false)} />}
    </>
  );
}
