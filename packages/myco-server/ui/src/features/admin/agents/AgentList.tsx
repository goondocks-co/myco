import { useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import type { AgentEntry, AgentsList } from '@goondocks/myco-shared/agents-list';
import { offeredPresets, PROFILE_HARNESSES, REASONING_TIERS, type ReasoningTier } from '@goondocks/myco-shared/execution-profile';
import { Button, Disclosure, IconButton, Input, Select, StatusChip } from '../../../design';
import { useSettings } from '../../../hooks/use-settings';
import { cn } from '../../../lib/cn';
import { harnessLabel } from '../../../lib/harness';
import { RowCard } from '../AdminFrame';
import { SIZE_WORDS } from '../settings/catalogue';
import { listedModels, modelWords } from './models';
import { listed, whenWithTime } from '../../today/words';
import type { AgentTask } from './AgentDialog';
import { kept, type useListChanges } from './use-list-changes';
import { canDoWords, doerOn, endWords, entriesOf, entryName, loginOf, loginUses, runnersOf, standingOf } from './words';

interface ListProps {
  list: AgentsList;
  /** The runner whose own list this is; null for the server's. */
  scope: string | null;
  /** Whether Myco works without being asked. */
  works: boolean;
  changes: ReturnType<typeof useListChanges>;
  onTask: (task: AgentTask) => void;
}

/** The ordered list of who does the work: each entry with its login, who pays and how it stands, and everything that changes it. */
export function AgentList({ list, scope, works, changes, onTask }: ListProps) {
  const entries = entriesOf(list, scope);
  const runners = runnersOf(list, scope);
  const [open, setOpen] = useState<string | null>(null);
  const now = Date.now();

  const move = (from: number, to: number) => {
    const next = [...entries];
    next.splice(to, 0, ...next.splice(from, 1));
    void changes.change({ list, scope, entries: kept(next), said: (after) => {
      const doing = after === undefined ? [] : [...new Set(runnersOf(after, scope).filter((runner) => runner.connected).map(doerOn))];
      const entry = after === undefined || doing.length !== 1 ? undefined : entriesOf(after, scope).find((each) => each.id === doing[0]);
      return works && entry !== undefined ? `${entryName(after!, entry, entriesOf(after!, scope))} does the work now` : 'Order changed';
    } });
  };

  return (
    <RowCard label="Who does Myco’s work">
      {entries.length > 0 && <ol className="flex flex-col divide-y divide-line">
        {entries.map((entry, index) => {
          const login = loginOf(list, entry);
          const standing = standingOf(entry, runners, { works, now });
          const label = entryName(list, entry, entries);
          const ends = endWords(login, now);
          const opened = open === entry.id;
          return (
            <li key={entry.id} className="flex flex-col gap-s3 px-s4 py-s4" data-agent-entry={entry.agent}>
              <div className="flex flex-col gap-s3 sm:flex-row sm:items-start sm:justify-between sm:gap-s4">
                <div className="flex min-w-0 gap-s4">
                  <span aria-hidden className={cn('inline-flex size-s6 shrink-0 items-center justify-center rounded-pill border t-small font-medium', standing.doing ? 'border-primary bg-primary text-on-primary' : 'border-line-strong text-ink')}>{index + 1}</span>
                  <div className="flex min-w-0 flex-col gap-s1">
                    <div className="flex flex-wrap items-center gap-x-s3 gap-y-s1">
                      <h3 className="t-body font-medium text-ink">{harnessLabel(entry.agent)}</h3>
                      {standing.chips.map((chip) => <StatusChip key={chip.words} tone={chip.tone}>{chip.words}</StatusChip>)}
                    </div>
                    <p className="t-body text-ink break-words" data-entry-login="">{login === undefined ? <span className="text-bad">Its login is gone. Give it a new one.</span>
                      : <>{login.name} <span className="t-small text-muted">· {loginUses(login)}</span></>}</p>
                    <div className="max-w-measure t-small text-muted" data-entry-standing="">
                      {standing.problems.map((words) => <p key={words}>{words}</p>)}
                      <p>{[
                        standing.problems.length > 0 && !standing.doing || standing.lastWorkedAt === null ? null : `Last worked ${whenWithTime(standing.lastWorkedAt, now)}.`,
                        canDoWords(list.cannotDo[entry.agent] ?? []), standing.also,
                      ].filter((part) => part !== null).join(' ')}</p>
                      {ends !== null && <p className="text-warn">{ends}</p>}
                    </div>
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-s1 pl-s10 sm:pl-0">
                  {(standing.needsLogin || login === undefined) && <Button aria-label={`New login for ${label}`} onClick={() => onTask({ mode: 'login', scope, entry })}>New login</Button>}
                  {entries.length > 1 && <>
                    <IconButton label={`Move ${label} up`} disabled={index === 0 || changes.pending} onClick={() => move(index, index - 1)}><ArrowUp aria-hidden className="size-s4" /></IconButton>
                    <IconButton label={`Move ${label} down`} disabled={index === entries.length - 1 || changes.pending} onClick={() => move(index, index + 1)}><ArrowDown aria-hidden className="size-s4" /></IconButton>
                  </>}
                  <Button variant="ghost" aria-expanded={opened} aria-label={`${opened ? 'Close' : 'Change'} ${label}`} onClick={() => setOpen(opened ? null : entry.id)}>{opened ? 'Close' : 'Change'}</Button>
                </div>
              </div>
              {opened && <EntryOptions list={list} scope={scope} entry={entry} label={label} changes={changes} onTask={onTask} />}
            </li>
          );
        })}
      </ol>}
      <div className="flex flex-col gap-s3 px-s4 py-s4 sm:flex-row sm:items-center sm:justify-between sm:gap-s6">
        <div className="max-w-measure t-small text-muted">
          <p data-list-runners="">{whoseWords(list, scope, entries.length)}</p>
          {changes.error !== null && <p role="alert" className="text-bad">{changes.error}</p>}
        </div>
        <Button className="shrink-0" variant={entries.length > 1 ? 'secondary' : 'primary'} onClick={() => onTask({ mode: 'add', scope })}>{entries.length === 0 ? 'Choose an agent' : 'Add a backup'}</Button>
      </div>
    </RowCard>
  );
}

/** Which runners the list is for, or, while it is empty, which agents they have. */
function whoseWords(list: AgentsList, scope: string | null, length: number): string {
  const runners = runnersOf(list, scope);
  if (scope !== null) return `This list is for ${runners[0]?.name ?? 'this runner'} only.`;
  if (list.runners.length === 0) return 'No machine runs Myco’s work yet. Add a runner below.';
  const apart = list.runners.filter((runner) => runner.ownList).map((runner) => runner.name);
  if (runners.length === 0) return `No runner uses this list: ${listed(apart)} ${apart.length === 1 ? 'has a list of its own' : 'have lists of their own'}.`;
  if (length === 0) return runners.map((runner) => runner.agents.length === 0 ? `No agent was found on ${runner.name}.` : `Found on ${runner.name}: ${listed(runner.agents.map(harnessLabel))}.`).join(' ');
  return `This list is for every runner${apart.length === 0 ? '' : ` except ${listed(apart)}, which ${apart.length === 1 ? 'has a list of its own' : 'have lists of their own'}`}. Now: ${listed(runners.map((runner) => runner.name))}.`;
}

const DEFAULT = '__default__';
const TYPED = '__typed__';

/** What opens under an entry: another login, a test now, removing it, and the model for each size of job. */
function EntryOptions({ list, scope, entry, label, changes, onTask }: Omit<ListProps, 'works'> & { entry: AgentEntry; label: string }) {
  const settings = useSettings();
  const entries = entriesOf(list, scope);
  const [typing, setTyping] = useState<{ tier: ReasoningTier; value: string } | null>(null);
  const profile = PROFILE_HARNESSES[entry.agent];
  const models = listedModels(settings.data?.models, entry.agent);
  const configurable = profile !== undefined && profile.allowedEfforts.length > 0;
  const set = (next: Partial<Pick<AgentEntry, 'models' | 'efforts'>>, said: string) => changes.change({
    list, scope, said: () => said, entries: kept(entries.map((each) => (each.id === entry.id ? { ...each, ...next } : each))),
  });
  /** A name typed stays in its field until it is saved, so a refused one can be corrected. */
  const setModel = async (tier: ReasoningTier, model: string | null) => {
    const refused = model === entry.models[tier] ? null : await set({ models: { ...entry.models, [tier]: model } }, 'Model changed');
    if (refused === null) setTyping(null);
  };
  const presets = offeredPresets(entry.agent, settings.data?.models ?? []);
  return (
    <div className="flex flex-col gap-s4 sm:pl-s10" data-entry-options="">
      <div className="flex flex-wrap gap-s2">
        <Button onClick={() => onTask({ mode: 'login', scope, entry })}>Use a different login</Button>
        <Button onClick={() => onTask({ mode: 'test', scope, entry })}>Test now</Button>
        <Button variant="danger" disabled={changes.pending} onClick={() => void changes.change({ list, scope, entries: kept(entries.filter((each) => each.id !== entry.id)), said: () => `${label} removed from the list` })}>Remove</Button>
      </div>
      {!configurable ? <p className="t-small text-muted">Myco can’t choose this agent’s models. It uses its own.</p> : <>
        <div className="grid gap-s3 sm:grid-cols-3">
          {REASONING_TIERS.map((tier) => {
            const current = entry.models[tier];
            const byDefault = profile.models[tier];
            const size = `${SIZE_WORDS[tier]} jobs`;
            return (
              <div key={tier} className="flex min-w-0 flex-col gap-s1">
                <span className="t-small text-ink-2">{size}</span>
                {typing?.tier === tier ? (
                  <form className="flex gap-s2" onSubmit={(event) => { event.preventDefault(); if (typing.value.trim() !== '') void setModel(tier, typing.value.trim()); }}>
                    <Input aria-label={`${size} model name`} value={typing.value} onChange={(event) => setTyping({ tier, value: event.target.value })} />
                    <Button type="submit" disabled={typing.value.trim() === '' || changes.pending}>Save</Button>
                  </form>
                ) : (
                  <Select label={size} value={current ?? DEFAULT} disabled={changes.pending}
                    onValueChange={(next) => (next === TYPED ? setTyping({ tier, value: current ?? '' }) : void setModel(tier, next === DEFAULT ? null : next))}
                    options={[
                      { value: DEFAULT, label: byDefault === null ? 'None: these jobs wait' : `${byDefault} (Myco’s choice)` },
                      ...models.map((model) => ({ value: model.id, label: modelWords(model, entry.agent) })),
                      ...(current !== null && !models.some((model) => model.id === current) ? [{ value: current, label: current }] : []),
                      { value: TYPED, label: 'Type a model name' },
                    ]} />
                )}
              </div>
            );
          })}
        </div>
        <p className="t-small text-muted">Myco decides which jobs are small, medium or large.</p>
        {presets.map((preset) => (
          <div key={preset.id} className="flex flex-wrap items-center gap-s3">
            <Button size="sm" disabled={changes.pending} onClick={() => void set({ models: { ...entry.models, ...preset.models } }, 'Models changed')}>Use {preset.label}</Button>
            <span className="t-small text-muted">{preset.description}</span>
          </div>
        ))}
        <Disclosure summary="How hard it thinks">
          <div className="grid gap-s3 sm:grid-cols-3">
            {REASONING_TIERS.map((tier) => (
              <div key={tier} className="flex min-w-0 flex-col gap-s1">
                <span className="t-small text-ink-2">{SIZE_WORDS[tier]} jobs</span>
                <Select label={`Effort on ${SIZE_WORDS[tier]!.toLowerCase()} jobs`} value={entry.efforts[tier] ?? DEFAULT} disabled={changes.pending}
                  options={[{ value: DEFAULT, label: `${profile.efforts[tier]} (Myco’s choice)` }, ...profile.allowedEfforts.map((effort) => ({ value: effort, label: effort }))]}
                  onValueChange={(next) => void set({ efforts: { ...entry.efforts, [tier]: next === DEFAULT ? null : next } }, 'Effort changed')} />
              </div>
            ))}
          </div>
        </Disclosure>
      </>}
    </div>
  );
}
