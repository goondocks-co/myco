import { useState } from 'react';
import type { Signal } from '@goondocks/myco-shared/signals';
import { ActionLink, Button } from '../../design';
import { decisionRefusalText, useDecideSignal } from '../../hooks/use-signals';
import { approveWords, askedAgainWords, noWords } from './decision-words';

/** A place to change what raises a signal. */
interface SettingLink { label: string; to: string }

/** Whether Myco is doing what a person approved, so nothing is asked of anyone meanwhile. */
export const underWay = ({ decision }: Signal): boolean => decision?.choice === 'approve' && decision.outcome === 'running';

/**
 * What a person can do about a signal, here: say yes to Myco's repair, after reading what it will do; take the step
 * themselves, by its link; or say no, and choose what happens instead. Which of these there are is the server's.
 */
export function Decide({ item, step, setting, now }: { item: Signal; step: SettingLink | null; setting?: SettingLink; now: number }) {
  const [declining, setDeclining] = useState(false);
  const decide = useDecideSignal();
  const approve = item.choices?.includes('approve') ? approveWords(item) : null;
  if (underWay(item)) return <p role="status" className="t-small text-muted">{approveWords(item)?.doing ?? 'Myco is on it'}. This goes away once Myco has checked that it worked.</p>;

  const answers = noWords(item);
  const again = askedAgainWords(item, now);
  const chosen = decide.isPending ? decide.variables.choice : null;
  const choose = (choice: 'approve' | 'leave' | 'turn_off') => decide.mutate({ kind: item.kind, key: item.key, choice, projectId: 'projectId' in item ? item.projectId : undefined });
  const refused = decide.error === null ? null : <p role="alert" className="t-small text-bad">{decisionRefusalText(decide.error)}</p>;

  if (declining) {
    return (
      <div className="flex flex-col gap-s2" role="group" aria-label="What should happen instead?">
        <p className="t-small font-medium text-ink">What should happen instead?</p>
        {answers.map(({ choice, label, means }) => (
          <div key={choice} className="flex flex-wrap items-center gap-x-s3 gap-y-s1">
            <Button size="sm" disabled={decide.isPending} pending={chosen === choice} onClick={() => choose(choice)}>{label}</Button>
            <span className="t-small text-muted">{means}</span>
          </div>
        ))}
        {setting !== undefined && <ActionLink to={setting.to}>{setting.label} →</ActionLink>}
        <div><Button size="sm" variant="ghost" disabled={decide.isPending} onClick={() => { decide.reset(); setDeclining(false); }}>Go back</Button></div>
        {refused}
      </div>
    );
  }
  return <>
    {again !== null && <p className="t-small text-ink-2">{again}</p>}
    {approve !== null && <p className="t-small text-muted">{approve.will}</p>}
    <div className="flex flex-wrap items-center gap-x-s4 gap-y-s1">
      {approve !== null && <Button size="sm" disabled={decide.isPending} pending={chosen === 'approve'} onClick={() => choose('approve')}>{approve.label}</Button>}
      {step !== null && <ActionLink to={step.to}>{step.label} →</ActionLink>}
      {answers.length > 0 ? <Button size="sm" variant="ghost" disabled={decide.isPending} onClick={() => { decide.reset(); setDeclining(true); }}>No, thanks</Button>
        : setting !== undefined && <ActionLink to={setting.to}>{setting.label} →</ActionLink>}
    </div>
    {refused}
  </>;
}
