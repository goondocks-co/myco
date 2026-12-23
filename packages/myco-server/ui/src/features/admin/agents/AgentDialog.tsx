import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { Check, Loader2, X } from 'lucide-react';
import { TEST_STEPS, type AgentEntry, type AgentsList, type AgentTest, type StartTest, type TestStep } from '@goondocks/myco-shared/agents-list';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { clockWords } from '@goondocks/myco-shared/time-words';
import { Button, CommandBlock, Dialog, DialogContent, DialogFooter, ErrorState, ExternalLink, Input, Select } from '../../../design';
import { saveRefusalWords, testRuns, useAgentTest, useStartTest } from '../../../hooks/use-agents';
import { useAgentPayers, useRunnerPages } from '../../../hooks/use-fleet';
import { cn } from '../../../lib/cn';
import { harnessLabel } from '../../../lib/harness';
import { listed } from '../../today/words';
import type { useListChanges } from './use-list-changes';
import { kept } from './use-list-changes';
import { canDoWords, entriesOf, entryName, loginChoices, needsUpdate, pasteRefusal, runnersOf, runnersWith, TEST_WAIT_MS, testProblem, type LoginChoice } from './words';

/** What the dialog was opened for, on which list; `everywhere` replaces the login wherever that list uses it for the agent. */
export type AgentTask = { scope: string | null } & ({ mode: 'add' } | { mode: 'login' | 'test'; entry: AgentEntry; everywhere?: boolean });

interface Props { task: AgentTask; list: AgentsList; works: boolean; changes: ReturnType<typeof useListChanges>; onClose: () => void }

/** One choice of several, as a card that shows more once it is picked. */
function Option({ name, value, title, detail, picked, disabled = false, onPick, children }: {
  name: string; value: string; title: string; detail: string; picked: boolean; disabled?: boolean; onPick: () => void; children?: ReactNode;
}) {
  return (
    <div className={cn('rounded-control border', picked ? 'border-primary bg-primary-bg' : 'border-line-strong', disabled && 'opacity-70')} data-option={value}>
      <label className={cn('flex min-h-tap items-start gap-s3 px-s4 py-s3', disabled ? 'cursor-not-allowed' : 'cursor-pointer')}>
        <input type="radio" name={name} value={value} checked={picked} disabled={disabled} onChange={onPick} className="mt-[3px] size-s4 shrink-0 accent-[var(--primary)]" />
        <span className="flex min-w-0 flex-col gap-s1">
          <span className="t-body font-medium text-ink">{title}</span>
          <span className="t-small text-muted">{detail}</span>
        </span>
      </label>
      {picked && children != null && <div className="flex flex-col gap-s2 px-s4 pb-s4 sm:pl-[44px]">{children}</div>}
    </div>
  );
}

function Options({ legend, children }: { legend: string; children: ReactNode }) {
  return <fieldset className="m-0 flex min-w-0 flex-col gap-s2 border-0 p-0"><legend className="sr-only">{legend}</legend>{children}</fieldset>;
}

const STEP_WORDS: Readonly<Record<TestStep, (agent: string, runner: string) => string>> = {
  agent: (agent, runner) => `${agent} is on ${runner}`,
  login: () => 'The login is accepted',
  job: () => 'A small real job finished',
};

/**
 * Adds an agent, gives one another login, or tries one as it is. Whatever is chosen is tried first on a runner, and
 * only what worked can be saved, so a test that fails leaves the list as it was.
 */
export function AgentDialog({ task, list, works, changes, onClose }: Props) {
  const entries = entriesOf(list, task.scope);
  const runners = runnersOf(list, task.scope);
  const { query: recordsQuery, runners: records } = useRunnerPages({ all: true });
  const fixed = useAgentPayers(task.mode === 'add').data?.fixed;
  const [step, setStep] = useState<'agent' | 'login' | 'test'>(task.mode === 'add' ? 'agent' : task.mode);
  const [agent, setAgent] = useState<string | null>(task.mode === 'add' ? null : task.entry.agent);
  const [choice, setChoice] = useState<LoginChoice | null>(null);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [on, setOn] = useState<string | null>(null);
  const [first, setFirst] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<{ id: string; at: number; choice: LoginChoice | null } | null>(null);
  const starting = useStartTest();
  const [stopped, setStopped] = useState(false);
  const read = useAgentTest(test?.id ?? null, stopped);
  const result = read.data;
  const waitedOut = test !== null && result?.state === 'waiting' && Math.max(read.dataUpdatedAt, Date.now()) - test.at >= TEST_WAIT_MS;
  useEffect(() => { if (waitedOut) setStopped(true); }, [waitedOut]);
  const content = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  // What had the focus leaves with its step, so the dialog, and with it its new title, takes it.
  useEffect(() => { if (opened.current) content.current?.focus(); opened.current = true; }, [step]);

  const canTest = (id: string): boolean => !needsUpdate(records.find((record) => record.id === id));
  const able = (id: string) => runnersWith(runners, id).filter((runner) => canTest(runner.id));
  const label = agent === null ? '' : harnessLabel(agent);
  const candidates = agent === null ? [] : able(agent).filter((runner) => choice === null || runner.hands.includes(choice.kind));
  const runnerId = candidates.find((runner) => runner.id === on)?.id ?? candidates[0]?.id;

  const run = async (login: StartTest['login'], tried: LoginChoice | null, where: string | undefined) => {
    if (agent === null) return;
    setError(null);
    setValue('');
    try {
      const begun = await starting.start({ agent, login, ...(where === undefined ? {} : { runnerId: where }) });
      setStopped(false);
      setTest({ id: begun.id, at: Date.now(), choice: tried });
      setStep('test');
    } catch (failure) {
      setError(`${saveRefusalWords(failure)}${tried?.paste === undefined || tried.saved !== undefined ? '' : ' Paste the login again to try once more.'}`);
    }
  };
  const retry = task.mode === 'test' ? () => void run({ id: task.entry.loginId }, null, runnerId) : null;
  // A test asked for from a row starts by itself, once the runners say which of them can run it.
  const asked = useRef(false);
  const recordsRead = !recordsQuery.isPending;
  useEffect(() => {
    if (task.mode !== 'test' || asked.current || !recordsRead) return;
    asked.current = true;
    if (runnerId === undefined) setError(unableWords(task.entry.agent));
    else retry?.();
  });

  function unableWords(id: string): string {
    const inContact = runners.filter((runner) => runner.connected);
    if (inContact.length === 0) return runners.length === 0 ? 'No machine runs Myco’s work yet. Add a runner first.' : `${listed(runners.map((runner) => runner.name))} can’t be reached now. Start it, then try again.`;
    const has = runnersWith(runners, id);
    if (has.length === 0) return `Not found on ${listed(inContact.map((runner) => runner.name))}. Install it there first.`;
    return `${listed(has.map((runner) => runner.name))} runs a Myco too old to test a login. Update it there first.`;
  }

  const pick = (next: LoginChoice) => { setChoice(next); setName(next.name); setValue(''); setError(null); };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (choice === null || agent === null || starting.pending) return;
    if (choice.saved !== undefined) { void run({ id: choice.saved.id }, choice, runnerId); return; }
    const pasted = value.trim();
    if (choice.paste !== undefined) {
      const refused = pasteRefusal(choice, agent, pasted);
      if (pasted === '') return;
      if (refused !== null) { setError(refused); return; }
    }
    void run({ kind: choice.kind, name: name.trim() || choice.name, ...(choice.paste === undefined ? {} : { value: pasted }) }, choice, runnerId);
  };

  const tried = test?.choice ?? null;
  const billed = tried !== null && tried.pays === 'use' && result !== undefined && !entries.some((entry) => entry.loginId === result.loginId);
  const firstBilled = !list.logins.some((login) => login.pays === 'use' && login.id !== result?.loginId && entries.some((entry) => entry.loginId === login.id));
  const replaced = (entry: AgentEntry): boolean => task.mode !== 'add' && (entry.id === task.entry.id || (task.everywhere === true && entry.agent === task.entry.agent && entry.loginId === task.entry.loginId));
  const save = async () => {
    if (agent === null || test === null || tried === null) return;
    const proven = { testId: test.id, agent };
    const loginName = tried.saved?.name ?? (name.trim() || tried.name);
    const accept = billed ? { acceptBilled: [result!.loginId] } : {};
    const refused = task.mode === 'add'
      ? await changes.change({ list, scope: task.scope, ...accept, entries: first ? [proven, ...kept(entries)] : [...kept(entries), proven],
        said: () => first || entries.length === 0 ? `${label} ${works ? 'does the work now' : 'is first in line now'}` : `${label} is ready to take over` })
      // The entry is left out and a new one takes its place, so undoing brings the old one back with its login.
      : await changes.change({ list, scope: task.scope, ...accept, said: () => `${label} uses ${loginName} now`,
        entries: entries.some(replaced)
          ? entries.flatMap((entry) => (replaced(entry) ? [{ ...proven, models: entry.models, efforts: entry.efforts }] : kept([entry])))
          : [...kept(entries), proven] });
    if (refused === null) onClose(); else setError(refused);
  };

  const problem = result === undefined ? null : testProblem(result, waitedOut);
  const worked = result?.state === 'worked';
  const title = step === 'agent' ? 'Which agent?'
    : step === 'login' ? `Which login should ${label} use?`
    : problem !== null ? problem.title : worked ? `${label} works` : `Testing ${label}`;
  const choices = agent === null ? [] : loginChoices(agent, runners.filter((runner) => canTest(runner.id)), list.logins, [...list.entries, ...Object.values(list.ownLists).flat()],
    new Set(entries.filter((entry) => entry.agent === agent).map((entry) => entry.loginId)));
  const toLogin = () => { setTest(null); setChoice(null); setValue(''); setError(null); setStep('login'); };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !changes.pending) onClose(); }}>
      <DialogContent ref={content} title={title} className="max-w-[560px]" data-agent-dialog={step}>
        {step === 'agent' && <>
          <Options legend="Which agent?">
            {Object.keys(HARNESS_CREDENTIALS).map((id) => {
              const found = able(id);
              const cannotDo = [...list.entries, ...Object.values(list.ownLists).flat()].find((entry) => entry.agent === id)?.cannotDo
                ?? fixed?.flatMap((work) => (work.agent === id ? [] : work.tasks));
              return <Option key={id} name="agent" value={id} title={harnessLabel(id)} picked={agent === id} disabled={found.length === 0} onPick={() => { setAgent(id); setChoice(null); }}
                detail={found.length === 0 ? unableWords(id) : `Found on ${listed(found.map((runner) => runner.name))}.${cannotDo === undefined ? '' : ` ${canDoWords(cannotDo)}`}`} />;
            })}
          </Options>
          <DialogFooter>
            <Button variant="ghost" onClick={onClose}>Cancel</Button>
            <Button variant="primary" disabled={agent === null} onClick={() => setStep('login')}>Next</Button>
          </DialogFooter>
        </>}

        {step === 'login' && <form className="flex flex-col gap-s4" onSubmit={submit} autoComplete="off">
          {choices.length === 0 ? <p className="t-body text-ink-2">{agent === null ? '' : unableWords(agent)}</p> : (
            <Options legend={title}>
              {choices.map((each) => (
                <Option key={each.id} name="login" value={each.id} title={each.title} detail={each.detail} picked={choice?.id === each.id} onPick={() => pick(each)}>
                  {each.kind === 'runner-sign-in' && each.saved === undefined
                    ? <p className="t-small text-ink-2">“Test it” gives you a page to open and a code to enter there.</p>
                    : each.paste !== undefined && <>
                      {each.paste.how !== null && <p className="t-small text-ink-2">{each.paste.how}</p>}
                      {each.paste.command !== undefined && <CommandBlock command={each.paste.command} />}
                      <Input type="password" autoComplete="off" spellCheck={false} aria-label={each.paste.label} placeholder={each.paste.label} value={value} onChange={(event) => setValue(event.target.value)} />
                    </>}
                </Option>
              ))}
            </Options>
          )}
          {choice !== null && choice.saved === undefined && (
            <label className="flex flex-col gap-s1 t-small text-ink-2">Name it, so you know it later
              <Input value={name} maxLength={80} onChange={(event) => setName(event.target.value)} />
            </label>
          )}
          {choice !== null && candidates.length > 1 && runnerId !== undefined && (
            <div className="flex flex-col gap-s1">
              <span className="t-small text-ink-2">{choice.kind === 'runner-sign-in' ? 'Sign in on' : 'Test it on'}</span>
              <Select label={choice.kind === 'runner-sign-in' ? 'Sign in on' : 'Test it on'} value={runnerId} onValueChange={setOn} options={candidates.map((runner) => ({ value: runner.id, label: runner.name }))} />
              {choice.kind === 'runner-sign-in' && <p className="t-small text-muted">The sign-in stays on that runner. The others need one of their own.</p>}
            </div>
          )}
          {error !== null && <p role="alert" className="t-small text-bad">{error}</p>}
          <DialogFooter>
            {task.mode === 'add' ? <Button variant="ghost" onClick={() => { setStep('agent'); setChoice(null); setValue(''); setError(null); }}>Back</Button> : <Button variant="ghost" onClick={onClose}>Cancel</Button>}
            <Button type="submit" variant="primary" pending={starting.pending} disabled={choice === null || (choice.paste !== undefined && value.trim() === '')}>Test it</Button>
          </DialogFooter>
        </form>}

        {step === 'test' && <>
          {read.isError ? <ErrorState error={read.error} onRetry={() => void read.refetch()}><p>How the test went couldn’t be read. Nothing was changed.</p></ErrorState> : (
            <div role="status" className="flex flex-col gap-s2" data-test-state={waitedOut ? 'not-taken' : result?.state ?? 'starting'}>
              {error === null && result !== undefined && <Steps test={result} label={label} ended={problem !== null || worked} />}
              {problem !== null && <p className="t-body text-ink">{problem.text}</p>}
            </div>
          )}
          {result !== undefined && testRuns(result) && !waitedOut && result.approve !== null && <Approve approve={result.approve} />}
          {worked && task.mode === 'add' && entries.length > 0 && (
            <Options legend="Where on the list?">
              <Option name="place" value="last" title={`Backup, after ${entryName(list, entries.at(-1)!, entries)}`} detail="Used only when those above it can’t run." picked={!first} onPick={() => setFirst(false)} />
              <Option name="place" value="first" title="First" detail={`Does the work from now on. ${entryName(list, entries[0]!, entries)} becomes the backup.`} picked={first} onPick={() => setFirst(true)} />
            </Options>
          )}
          {worked && billed && <p className="t-small text-warn" data-billed="">
            {`${firstBilled ? 'This is the first login here that is billed for use.' : 'This login is billed for use.'} When work reaches it, on ${listed(runners.map((runner) => runner.name))}, it costs money without asking again.`}
          </p>}
          {error !== null && <p role="alert" className="t-small text-bad">{error}</p>}
          <DialogFooter>
            {!(worked && tried === null) && <Button variant="ghost" disabled={changes.pending} onClick={onClose}>Cancel</Button>}
            {problem !== null && !problem.login && retry !== null && <Button onClick={() => { setTest(null); retry(); }} pending={starting.pending}>Test again</Button>}
            {problem !== null && <Button variant="primary" onClick={toLogin}>{task.mode === 'test' ? 'Give it a new login' : 'Try another login'}</Button>}
            {worked && tried === null && <Button variant="primary" onClick={() => { changes.say(`${label} works`); onClose(); }}>Done</Button>}
            {worked && tried !== null && <Button variant="primary" pending={changes.pending} onClick={() => void save()}>
              {task.mode !== 'add' ? 'Use this login' : entries.length === 0 ? `Start with ${label}` : first ? 'Put it first' : 'Add as a backup'}
            </Button>}
          </DialogFooter>
        </>}
      </DialogContent>
    </Dialog>
  );
}

/** The three things a test does, each marked as it is done, and the one that failed. */
function Steps({ test, label, ended }: { test: AgentTest; label: string; ended: boolean }) {
  const next = TEST_STEPS.find((step) => !test.done.includes(step));
  return (
    <ul className="flex flex-col gap-s2">
      {TEST_STEPS.map((step) => {
        const state = test.done.includes(step) ? 'done' : step !== next ? 'later' : ended ? 'failed' : 'now';
        return (
          <li key={step} className={cn('flex items-center gap-s2 t-body', state === 'done' ? 'text-ok' : state === 'failed' ? 'text-bad' : 'text-muted')} data-step={step} data-step-state={state}>
            <span className="inline-flex size-s5 shrink-0 items-center justify-center">
              {state === 'done' ? <Check role="img" aria-label="Done:" className="size-s4" /> : state === 'failed' ? <X role="img" aria-label="Not done:" className="size-s4" />
                : state === 'now' ? <Loader2 role="img" aria-label="Now:" className="size-s4 animate-spin" /> : null}
            </span>
            {STEP_WORDS[step](label, test.runnerName)}
          </li>
        );
      })}
      {test.state === 'waiting' && !ended && <li className="t-small text-muted">Waiting for {test.runnerName} to take the test.</li>}
    </ul>
  );
}

/** The page to open and the code to enter there, for a sign-in a person approves elsewhere. */
function Approve({ approve }: { approve: NonNullable<AgentTest['approve']> }) {
  const page = /^https:\/\//.test(approve.url);
  return (
    <div className="flex flex-col gap-s2 rounded-control border border-primary bg-primary-bg px-s4 py-s3" data-approve="">
      <p className="t-body text-ink">
        Open {page ? <ExternalLink href={approve.url}>the ChatGPT sign-in page</ExternalLink> : <span className="t-mono break-all">{approve.url}</span>} and enter the code <strong className="t-mono select-all" data-approve-code="">{approve.code}</strong>.
      </p>
      <p className="t-small text-muted">The code works until {clockWords(approve.endsAt)}. This goes on by itself once you approve it.</p>
    </div>
  );
}
