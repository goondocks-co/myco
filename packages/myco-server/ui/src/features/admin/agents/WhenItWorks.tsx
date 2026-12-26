import { useState } from 'react';
import { BUDGET_DEFAULT_USD, type BudgetStatus } from '@goondocks/myco-shared/budget-status';
import { dayWords } from '@goondocks/myco-shared/time-words';
import { Button, Input, Switch } from '../../../design';
import { permissionOf, useMe } from '../../../hooks/use-me';
import { isSettingsConflict, settingsRefusalText, useSettingsActions } from '../../../hooks/use-settings';
import { useStatus } from '../../../hooks/use-status';
import { AdminSection, RowCard, SettingRow } from '../AdminFrame';
import { useMemberNames } from '../members';
import type { LeafRow } from '../settings/wire';

export const SCHEDULE_LEAF = 'agent.scheduled_tasks_enabled';
const BUDGET_LEAF = 'agent.budget.daily_usd';

/** Who last changed a setting and on what day, "you" for the viewer; or that it is the default. */
export function changeNote(row: LeafRow | undefined, name: string | null, viewerId: string | null, now: number = Date.now()): string {
  if (row === undefined || !row.configured) return 'Default';
  const who = row.updatedBy !== null && row.updatedBy === viewerId ? 'you' : name;
  const day = row.updatedAt === null ? '' : ` on ${dayWords(row.updatedAt, now)}`;
  return who === null ? `Changed${day}` : `Changed by ${who}${day}`;
}

const usd = (value: number): string => `$${Number.isInteger(value) ? value : value.toFixed(2)}`;

/**
 * What counts against the budget in the trailing day, as the server's admission accounting holds it: settled spend
 * and estimates for runs still going or with no reported cost. Each state the read can be in says so.
 */
export function budgetCountWords(read: { isPending: boolean; isError: boolean }, budget: BudgetStatus | undefined): string {
  if (read.isPending) return 'Reading what counts against the budget';
  if (read.isError) return 'Couldn’t read what counts against the budget';
  if (budget === undefined) return 'What counts against the budget is unavailable on this server';
  if (!budget.active) return `The budget is not applied: ${budget.reason ?? 'no reason given'}`;
  if (budget.state === 'building' || budget.automaticUsd === null) return 'Still measuring what counts against the budget';
  return `$${(budget.automaticUsd + (budget.manualUsd ?? 0)).toFixed(2)} counts against it now: what was spent in the last 24 hours, plus estimates for runs still going or not yet priced`;
}

/** A value being typed, with the revision of the setting it started from: a save carries that revision, never a newer one. */
interface Draft { value: string; revision: number | undefined }

const revisionOf = (row: LeafRow | undefined): number | undefined => (row === undefined ? undefined : Number(row.revision));
/** Whether the server could say what a setting is: a row it answered for, in a known state. */
const known = (row: LeafRow | undefined): row is LeafRow => row !== undefined && row.state !== 'unknown';

/** "When it works, and how much": the switch that lets Myco work unasked, and the most it may spend in a day, each saying who changed it. */
export function WhenItWorks({ rows }: { rows: ReadonlyMap<string, LeafRow> }) {
  const me = useMe();
  const permission = permissionOf(me.data, 'settings');
  const viewerId = me.data?.member?.id ?? null;
  const nameOf = useMemberNames();
  const actions = useSettingsActions();
  const status = useStatus();
  const [error, setError] = useState<{ leaf: string; words: string } | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const schedule = rows.get(SCHEDULE_LEAF);
  const budget = rows.get(BUDGET_LEAF);
  const pending = actions.setLeaf.isPending || actions.resetLeaf.isPending;
  const admin = permission.allowed;
  const refused = (leaf: string) => (failure: unknown) => {
    if (isSettingsConflict(failure)) setDraft(null);
    setError({ leaf, words: settingsRefusalText(failure) });
  };
  const save = (leaf: string, value: unknown, revision: number | undefined) => {
    setError(null);
    actions.setLeaf.mutate({ leaf, value, revision }, { onSuccess: () => setDraft(null), onError: refused(leaf) });
  };
  const resetBudget = () => {
    setError(null);
    actions.resetLeaf.mutate({ leaf: BUDGET_LEAF, revision: revisionOf(budget) }, { onSuccess: () => setDraft(null), onError: refused(BUDGET_LEAF) });
  };
  const amount = typeof budget?.effective === 'number' ? budget.effective : null;
  const edit = (value: string) => setDraft((was) => ({ value, revision: was?.revision ?? revisionOf(budget) }));
  const commitBudget = () => {
    if (draft === null || pending) return;
    const next = Number(draft.value);
    if (draft.value.trim() === '' || !Number.isFinite(next) || next < 1) { setError({ leaf: BUDGET_LEAF, words: 'Enter an amount of at least $1.' }); return; }
    if (next === amount && draft.revision === revisionOf(budget)) { setDraft(null); return; }
    save(BUDGET_LEAF, next, draft.revision);
  };
  const statusOf = (leaf: string, row: LeafRow | undefined, extra: string | null = null) => (error?.leaf === leaf ? error.words
    : [known(row) ? changeNote(row, row.configured ? nameOf(row.updatedBy) : null, viewerId) : 'Not known right now: the server could not say what this is set to', extra, admin ? null : permission.reason].filter(Boolean).join(' · '));
  const on = schedule?.effective === true;

  return (
    <AdminSection id="scheduling" title="When it works, and how much">
      <RowCard label="When it works, and how much">
        <SettingRow
          inline
          setting={SCHEDULE_LEAF}
          label="Work without being asked"
          htmlFor={known(schedule) ? 'work-on-its-own' : undefined}
          note={!known(schedule) ? 'Whether Myco works without being asked is unavailable until the server answers.'
            : on ? 'Myco learns from sessions as they finish.' : 'Off, except that finished sessions still get a title and summary, and projects with Curate overlapping spores on keep curating. Both can cost money and count against the budget. Everything else waits until you start it.'}
          status={statusOf(SCHEDULE_LEAF, schedule)}
          refused={error?.leaf === SCHEDULE_LEAF}
          control={known(schedule)
            ? <Switch id="work-on-its-own" aria-label="Work without being asked" checked={on} disabled={!admin || pending} onCheckedChange={(checked) => save(SCHEDULE_LEAF, checked, revisionOf(schedule))} />
            : <span className="t-small text-muted">Unavailable</span>}
        />
        <SettingRow
          setting={BUDGET_LEAF}
          label="Daily budget"
          htmlFor={known(budget) ? 'daily-budget' : undefined}
          note="An estimate across every agent on the list, not a bill. At the limit, Myco waits. Work you start by hand still runs, and counts."
          status={statusOf(BUDGET_LEAF, budget, budgetCountWords(status, status.data?.budget))}
          refused={error?.leaf === BUDGET_LEAF}
          details={budget?.configured === true && admin
            ? <div className="mt-s1"><Button size="sm" variant="ghost" disabled={pending} onClick={resetBudget}>{`Use default (${usd(BUDGET_DEFAULT_USD)})`}</Button></div> : null}
          control={known(budget) ? <div className="flex w-full items-center justify-end gap-s2">
            <span className="t-body text-muted">$</span>
            <Input
              id="daily-budget"
              aria-label="Daily budget in dollars"
              type="number"
              inputMode="decimal"
              className="flex-1"
              min={1}
              step={0.01}
              value={draft?.value ?? (amount === null ? '' : String(amount))}
              readOnly={!admin || pending}
              onChange={(event) => edit(event.target.value)}
              onBlur={commitBudget}
              onKeyDown={(event) => { if (event.key === 'Enter') commitBudget(); }}
            />
          </div> : <span className="t-small text-muted">Unavailable</span>}
        />
      </RowCard>
    </AdminSection>
  );
}
