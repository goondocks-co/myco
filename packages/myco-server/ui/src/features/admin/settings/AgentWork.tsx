import { agentSignInRefusal } from '@goondocks/myco-shared/vocabulary';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';
import { agentHasStoredKey, isRunnerCredentialChoice, retiredChoiceHoldWords, QUEUE_REASON_WORDS, RUNNER_CREDENTIAL_CHOICES, RUNNER_PAYER_LABELS, RUNNER_SIGN_IN_WORDS, storedKeyFailureWords, type RunnerCredentialChoice, type RunnerSignInSource } from '@goondocks/myco-shared/runner-fleet';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { agentRuleWords, agentWorkKind, passedOnce, payerWords, standingLines, type FixedAgentWork, type PassedAgent } from '@goondocks/myco-shared/agent-work';
import { Button, ErrorState, Select } from '../../../design';
import { useAgentPayers, type AgentPayersAnswer } from '../../../hooks/use-fleet';
import { useIsAdmin } from '../../../hooks/use-me';
import { settingsRefusalText, useSecrets, useSettingsActions } from '../../../hooks/use-settings';
import { ApiError, fetchJson, postJson } from '../../../lib/api';
import { harnessLabel } from '../../../lib/harness';
import { thenRead } from '../../../lib/query-client';
import { refreshFleet } from '../runners/refresh-fleet';
import { RunnerFallbackStatus } from '../RunnerFallbackStatus';
import { AdminSection, RowCard, SettingRow } from '../AdminFrame';
import { keyKindWords } from './Credentials';
import { KeyDialog, keyLabel } from './KeyDialog';
import { AgentListField, agentListRefusal } from './LeafControl';
import type { LeafGroup } from './catalogue';
import type { LeafRow } from './wire';

/** The agent choice's value while no agent is chosen. */
const NO_PREFERENCE = '__none__';

/** `GET /api/runners/check`, as the server answers it. */
interface AgentWorkCheck { task: string; observedAt: number; reason: keyof typeof QUEUE_REASON_WORDS | 'budget'; takers: Array<{ agent: string; runners: Array<{ id: string; name: string; payer?: RunnerSignInSource; busy?: true }> }>; blocked?: Array<{ id: string; name: string; passed: PassedAgent[] }> }

const HOLD_WORDS: Readonly<Record<AgentWorkCheck['reason'], string>> = {
  ...QUEUE_REASON_WORDS,
  budget: 'Today’s work budget is used up; automatic work waits until spending over the last day falls below it. Work started by hand still runs.',
};

/** The answer of a check in one sentence: which runner would take the work, or the one thing in the way. */
export function checkWords(check: AgentWorkCheck): string {
  const blocked = (check.blocked ?? []).map((runner) => runner.passed.length === 0 ? `${runner.name} has no agent it can run.` : runner.passed.map((candidate) => candidate.words).join(' '));
  if (check.takers.length === 0) return [`Not now. ${HOLD_WORDS[check.reason]}`, ...blocked].join(' ');
  const names = check.takers.flatMap((taker) => taker.runners.map((runner) => runner.name + (runner.payer === undefined ? '' : ` using ${RUNNER_SIGN_IN_WORDS[runner.payer]}`)));
  const who = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(', ')} or ${names.at(-1)!}`;
  const agents = [...new Set(check.takers.map((taker) => harnessLabel(taker.agent)))].join(' or ');
  const hold = HOLD_WORDS[check.reason];
  const busy = check.takers.flatMap((taker) => taker.runners.filter((runner) => runner.busy === true).map((runner) => runner.name));
  if (check.reason === 'capacity' && busy.length > 0) {
    const doing = busy.length === 1 ? `${busy[0]} is doing a job now` : `${busy.slice(0, -1).join(', ')} and ${busy.at(-1)!} are doing jobs now`;
    return [`Your choices work: ${who} would take it with ${agents}. ${doing}, so it starts when that ends.`, ...blocked].join(' ');
  }
  const answer = check.reason === 'ready' ? `Ready: ${who} would take it now, with ${agents}.` : `Not now: ${who} could take it with ${agents}, but ${hold.charAt(0).toLowerCase()}${hold.slice(1)}`;
  return [answer, ...blocked].join(' ');
}

/**
 * The help under the agent choice, said once for the whole card: the rule that moves work between agents, which backup
 * can't take over on any runner now, and the work no other agent can take.
 */
function agentNote(preferred: string | null, next: readonly string[], fixedWork: readonly FixedAgentWork[], unable: readonly string[]): string {
  const order = preferred === null ? next : [preferred, ...next];
  const fixed = fixedWork.filter(({ agent }) => order.some((item) => item !== agent));
  return [agentRuleWords(order, unable), ...fixed.map(({ agent, tasks }) => `${capitalized(tasks.map(agentWorkKind).join(' and '))} always use ${harnessLabel(agent)}; another agent can’t take them over.`)].join(' ');
}

const capitalized = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** Who does each kind of agent work on each runner now, and why an earlier agent was passed over, as the server's evaluator answers it. */
function WhoWorks({ today, fixed }: { today: AgentPayersAnswer['today']; fixed: readonly FixedAgentWork[] }) {
  const listed = today.filter((runner) => runner.work !== undefined && runner.work.length > 0);
  if (listed.length === 0) return null;
  return (
    <ul className="flex flex-col gap-s2 t-meta" aria-label="Who does the work on each runner" data-who-works="">
      {listed.map((runner) => (
        <li key={runner.id} className="flex flex-col gap-s1">
          <span className="font-medium">{runner.connected === false ? `${runner.name} · out of contact` : runner.name}</span>
          <ul className="flex flex-col gap-s1 text-faint">
            {standingLines(runner.work ?? [], runner.name, fixed).map((line) => (
              <li key={line.tasks.join()} data-standing={line.agent ?? 'waits'}>{`${capitalized(line.tasks.map(agentWorkKind).join(', '))}: ${line.text}`}</li>
            ))}
            {passedOnce(runner.work ?? []).map((candidate) => (
              <li key={candidate.reason} data-passed={candidate.reason}>{candidate.agent === null ? candidate.words : `Not ${harnessLabel(candidate.agent)}: ${candidate.words}`}</li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

/** Whether a backup could take over on each runner in contact now, and if not, why and what fixes it. */
function CanTakeOver({ agent, today }: { agent: string; today: AgentPayersAnswer['today'] }) {
  const lines = today.flatMap((runner) => {
    const on = runner.chosen?.find((entry) => entry.agent === agent);
    if (on === undefined) return [];
    const text = on.can ? `${runner.name}: could take over now${on.payer === undefined ? '' : `, using ${payerWords(agent, on.payer, runner.name)}`}.`
      : `${runner.name}: can’t take over. ${on.passed.map((candidate) => candidate.words).join(' ') || `${harnessLabel(agent)} can’t run there.`}`;
    return [{ id: runner.id, can: on.can, text }];
  });
  if (lines.length === 0) return null;
  return (
    <ul className="flex flex-col gap-s1 px-s3 t-meta" aria-label={`Whether ${harnessLabel(agent)} could take over`}>
      {lines.map((line) => <li key={line.id} className={line.can ? 'text-faint' : 'text-bad'} data-takes-over={line.can ? 'yes' : 'no'}>{line.text}</li>)}
    </ul>
  );
}

const CHOICE_WORDS: Readonly<Record<RunnerCredentialChoice, string>> = { own: 'its own sign-in', stored: 'the stored key', 'stored-first': RUNNER_PAYER_LABELS['stored-first'] };

/** Why the server refused to change who pays, in plain words. */
function signInRefusal(error: unknown, agent: string): string {
  const code = error instanceof ApiError ? (error.body as { error?: unknown } | null)?.error : undefined;
  if (code === agentSignInRefusal.key.credential_unavailable) return `Nothing was saved: no usable key is stored for ${harnessLabel(agent)}.`;
  if (code === agentSignInRefusal.key.conflict) return 'Nothing was saved: a runner changed while you chose. Choose again.';
  return settingsRefusalText(error);
}

/**
 * Work that needs an agent, in three steps: which agent runners try first, who pays for it, and whether a run could
 * start now. The agents offered and each runner's payment come from every registered runner, as the server reads them.
 */
export function AgentWork({ group, rows }: { group: LeafGroup; rows: ReadonlyMap<string, LeafRow> }) {
  const admin = useIsAdmin();
  const payers = useAgentPayers();
  const actions = useSettingsActions();
  const [error, setError] = useState<string | null>(null);
  const stored = rows.get('worker.harness')?.effective;
  const preferred = typeof stored === 'string' && stored !== '' ? stored : null;
  const fallback = rows.get('worker.harness_fallback')?.effective;
  const order = (Array.isArray(fallback) ? fallback : []).filter((item): item is string => typeof item === 'string' && item !== '');
  const retirement = retiredChoiceHoldWords(preferred, order);
  const next = order.filter((item) => item !== preferred);
  const offered = (payers.data?.agents ?? []).map((entry) => entry.agent);
  const today = payers.data?.today ?? [];
  const options = [
    { value: NO_PREFERENCE, label: 'No preference' },
    ...offered.map((id) => ({ value: id, label: harnessLabel(id) })),
    ...(preferred !== null && !offered.includes(preferred) ? [{ value: preferred, label: `${harnessLabel(preferred)} (no runner offers it)` }] : []),
  ];
  // With no agent chosen, who pays is set for the agent runners use today, and the row says so.
  const todayAgent = today.find((runner) => runner.agent !== null)?.agent ?? null;
  const attentionAgent = payers.data?.agents.find(entry => entry.waiting?.length || entry.fallbacks?.length)?.agent ?? null;
  const payingFor = retirement === null ? preferred ?? todayAgent ?? attentionAgent : null;

  const backup = group.leaves.find((field) => field.leaf === 'worker.harness_fallback');
  const fixed = payers.data?.fixed ?? [];
  // A backup no runner in contact could run by itself now is named as such, and the rule promises it nothing.
  const connected = today.filter((runner) => runner.connected !== false && runner.chosen !== undefined);
  const unable = next.filter((agent) => connected.length > 0 && connected.every((runner) => runner.chosen?.find((entry) => entry.agent === agent)?.can !== true));
  const chosen = preferred === null ? next : [preferred, ...next];
  const paying = retirement !== null ? [] : chosen.length > 0 ? chosen : payingFor === null ? [] : [payingFor];

  const save = (value: string) => {
    setError(null);
    actions.setLeaf.mutate({ leaf: 'worker.harness', value: value === NO_PREFERENCE ? null : value }, { onError: (failure) => setError(settingsRefusalText(failure)) });
  };
  const [backupError, setBackupError] = useState<string | null>(null);
  // Removing the last backup saves an empty list: no backup.
  const saveBackups = (agents: string[]) => {
    const refusal = agentListRefusal(agents);
    if (refusal !== null) { setBackupError(refusal); return; }
    setBackupError(null);
    actions.setLeaf.mutate({ leaf: 'worker.harness_fallback', value: agents }, { onError: (failure) => setBackupError(settingsRefusalText(failure)) });
  };

  return (
    <AdminSection id={group.id} title="Work that needs an agent" description="Learning from sessions, code maps and tidying knowledge. A coding agent on one of your runners does this.">
      {payers.isError && <ErrorState error={payers.error} onRetry={() => void payers.refetch()} />}
      <RowCard label="Work that needs an agent">
        <SettingRow
          setting="worker.harness"
          label="Agent"
          htmlFor="agent-work-agent"
          note={<span data-agent-note="">{retirement ?? agentNote(preferred, next, fixed, unable)}</span>}
          details={retirement === null ? <WhoWorks today={today} fixed={fixed} /> : undefined}
          status={error ?? (payers.isSuccess && offered.length === 0 ? 'No runner offers an agent yet. Add a runner under Myco’s work → Runners.' : undefined)}
          refused={error !== null}
          control={<Select id="agent-work-agent" label="Agent" value={preferred ?? NO_PREFERENCE} disabled={!admin || actions.setLeaf.isPending} options={options} onValueChange={save} />}
        />
        {backup !== undefined && (
          <SettingRow
            setting={backup.leaf}
            label={backup.label}
            stacked
            status={backupError ?? undefined}
            refused={backupError !== null}
            control={<AgentListField label={backup.label} none={backup.none} agents={Array.isArray(fallback) ? fallback : []} readOnly={!admin} pending={actions.setLeaf.isPending}
              onSave={saveBackups} detail={(agent) => <CanTakeOver agent={agent} today={connected} />} />}
          />
        )}
        {payers.data !== undefined && paying.map((agent, index) => (
          <PaidBy key={agent} agent={agent} first={index === 0} forToday={preferred === null && agent === todayAgent} agents={payers.data!.agents} />
        ))}
        <CheckRow />
      </RowCard>
    </AdminSection>
  );
}

/**
 * Who pays for an agent's work: one choice the server sets on every registered runner that offers the agent, all or
 * nothing, with one line per runner on what it uses now. A stored key with none usable saves nothing and offers to add one.
 */
function PaidBy({ agent, first = true, forToday, agents }: { agent: string; first?: boolean; forToday: boolean; agents: AgentPayersAnswer['agents'] }) {
  const entry = agents.find(candidate => candidate.agent === agent);
  const admin = useIsAdmin();
  const client = useQueryClient();
  const secrets = useSecrets();
  const [error, setError] = useState<string | null>(null);
  const [missing, setMissing] = useState<RunnerCredentialChoice | null>(null);
  const [adding, setAdding] = useState(false);
  const slot = HARNESS_CREDENTIALS[agent]?.slot ?? null;
  const runners = entry?.runners ?? [];
  const choices = runners.map((runner) => runner.choice);
  const value = choices.length === 0 ? 'own' : choices.every((choice) => choice === choices[0]) && choices[0] !== null ? choices[0]! : '';
  const set = useMutation({
    mutationFn: (choice: RunnerCredentialChoice) => postJson('/api/runners/sign-in', { agent, choice }),
    ...thenRead(() => refreshFleet(client)),
  });
  const secret = slot === null ? undefined : secrets.data?.secrets.find((row) => row.name === slot);
  const apply = (choice: RunnerCredentialChoice, afterKey = false) => set.mutate(choice, {
    onError: (failure) => setError(`${afterKey ? `The key was saved, but “${RUNNER_PAYER_LABELS[choice]}” wasn’t set. ` : ''}${signInRefusal(failure, agent)}`),
  });
  const choose = (choice: string) => {
    setError(null);
    setMissing(null);
    if (!isRunnerCredentialChoice(choice)) return;
    // Either choice that pays with a stored key needs one: ask for it, and apply the choice once it is saved. A key
    // that is stored but refused still serves "stored first": the runner's own sign-in carries the work meanwhile.
    const keyed = entry?.storedUsable === true || (choice === 'stored-first' && secret?.configured === true);
    if (choice !== 'own' && !keyed) { setMissing(choice); return; }
    apply(choice);
  };
  const kind = slot === null || secret === undefined ? null : keyKindWords(slot, secret.kind);
  const label = harnessLabel(agent);
  // The first agent's row is "Paid by"; each backup has its own, so a backup's payment is set where its words point.
  const rowLabel = first ? 'Paid by' : `Paid by for ${label}`;
  const selectId = first ? 'agent-work-payer' : `agent-work-payer-${agent}`;
  const lead = forToday ? `For ${label}, the agent your runners use today. ` : first ? '' : `For ${label}, if it takes over. `;
  const fallbacks = agents.flatMap(candidate => (candidate.fallbacks ?? []).map(notice => ({
    ...notice, runnerName: candidate.runners.find(runner => runner.id === notice.runnerId)?.name ?? 'A runner',
  })));
  const waiting = entry?.waiting?.[0];
  const waitingNames = runners.filter(runner => entry?.waiting?.some(notice => notice.runnerId === runner.id)).map(runner => runner.name);
  const waitingStatus = waiting === undefined ? undefined : `${waitingNames.join(', ')} · ${storedKeyFailureWords(waiting.failure, waiting.slot)}`;
  const fallbackStatus = fallbacks.length === 0 ? undefined : 'Using runners’ own sign-in while the key is unavailable.';
  const payerNote = value === 'stored'
    ? `${slot === null ? 'A stored key' : `${keyLabel(slot)}${secret?.maskedValue == null ? '' : ` ${secret.maskedValue}`}`}, stored on this server. If it stops working, the work waits; it never falls back to a runner’s own sign-in.`
    : value === 'stored-first' ? 'The runner uses a stored key when it works and its own sign-in while the key is unavailable.'
    : value === 'own' ? `Each runner pays with its own sign-in to ${label}.` : 'Runners differ. Choose one to set it on every runner.';
  return (
    <>
      <SettingRow
        stacked
        setting={first ? 'paid-by' : `paid-by-${agent}`}
        label={rowLabel}
        htmlFor={selectId}
        notice={<RunnerFallbackStatus notices={fallbacks} />}
        note={<>
          <span>{`${lead}${payerNote}`}</span>
          {(value === 'stored' || value === 'stored-first') && kind !== null && <span className="mt-s1 block" data-key-kind={secret?.kind}>{kind}</span>}
        </>}
        status={error ?? waitingStatus ?? fallbackStatus}
        refused={error !== null || waiting !== undefined}
        details={<>
          {missing !== null && (
            <div role="alert" className="flex flex-wrap items-center gap-s2 t-small text-bad" data-paid-by-missing="">
              <span>{slot === null ? `${label} can’t use a stored key; nothing was saved.` : `No usable key is stored for ${label}, so nothing was saved.`}</span>
              {slot !== null && admin && <Button size="sm" onClick={() => setAdding(true)}>{secret?.configured === true ? 'Replace the key' : 'Add the key'}</Button>}
            </div>
          )}
          <ul className="flex flex-col gap-s1 t-meta text-faint" aria-label={`What each runner uses for ${label}`}>
            {runners.length === 0 && <li>No runner offers {label} yet.</li>}
            {runners.map((runner) => <li key={runner.id} data-runner-payer={runner.choice ?? 'unset'}>{`${runner.name}: ${runner.choice === null ? 'needs choosing again' : CHOICE_WORDS[runner.choice]}`}</li>)}
          </ul>
        </>}
        control={(
          <Select
            id={selectId}
            label={rowLabel}
            wrap
            className="max-w-measure"
            value={value}
            placeholder="Differs by runner"
            disabled={!admin || set.isPending || runners.length === 0}
            options={RUNNER_CREDENTIAL_CHOICES.filter(choice => choice !== 'stored-first' || agentHasStoredKey(agent))
              .map(choice => ({ value: choice, label: RUNNER_PAYER_LABELS[choice] }))}
            onValueChange={choose}
          />
        )}
      />
      <KeyDialog name={adding && slot !== null ? slot : null} replacing={secret?.configured === true}
        onSaved={() => { if (missing !== null) apply(missing, true); }} onClose={() => { setAdding(false); setMissing(null); }} />
    </>
  );
}

/** Asks the server whether a run could start now with these choices, and says the answer in one sentence. Starts nothing. */
function CheckRow() {
  const check = useMutation({ mutationFn: () => fetchJson<AgentWorkCheck>('/api/runners/check') });
  return (
    <SettingRow
      setting="agent-work-check"
      label="Check"
      note="Asks whether learning from sessions could start now with these choices. Nothing runs and nothing is spent."
      status={check.isError ? settingsRefusalText(check.error) : check.data === undefined ? undefined : `${checkWords(check.data)} Checked ${agoWords(check.data.observedAt, Date.now())}.`}
      refused={check.isError}
      control={<Button size="sm" pending={check.isPending} onClick={() => check.mutate()}>Check now</Button>}
    />
  );
}
