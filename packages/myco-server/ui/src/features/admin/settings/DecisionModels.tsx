import { useState } from 'react';
import type { ReceivedDecisionState } from '@goondocks/myco-shared/decision-contract';
import { DECISION_USE_WORDS, decisionHoldWords, KEYED_DECISION_MODEL } from '@goondocks/myco-shared/decision-words';
import { dateTimeWords } from '@goondocks/myco-shared/time-words';
import type { DecisionStanding } from '@goondocks/myco-shared/vocabulary';
import { Button, ErrorState, Link, LoadingState } from '../../../design';
import { useDecisionModels, useSecrets } from '../../../hooks/use-settings';
import { formatUsd } from '../../../lib/format';
import { STORED_KEYS_ADDRESS } from '../../../routes/nav';
import { AdminSection, RowCard, SettingRow } from '../AdminFrame';
import { KeyDialog } from './KeyDialog';

type Provider = ReceivedDecisionState['providers'][number];

const STANDING_WORDS: Readonly<Record<DecisionStanding, string>> = {
  answering: 'Answering now',
  next: 'Next in line',
  held: 'Held',
  no_key: 'No key stored',
  not_offered: 'Not available on this server',
};

const wordText = (word: Provider['id']): string => (typeof word === 'string' ? word : word.text);
const questionLabel = (use: ReceivedDecisionState['thresholds'][number]['use']): string => (typeof use === 'string' ? DECISION_USE_WORDS[use] : use.text);

/** Where one provider stands, with why it is held and when it is asked again; `due` where the next question asks it. */
function standingWords({ standing, hold }: Provider, due: boolean): string {
  const stands = typeof standing === 'string' ? STANDING_WORDS[standing] : standing.text;
  if (hold === null) return stands;
  const since = hold.since === null ? '' : ` since ${dateTimeWords(hold.since)}`;
  return `${stands}${since}: ${decisionHoldWords(hold.reason)}.${hold.retryAt === null ? '' : due ? ' The next question asks it once more.' : ` The first question after ${dateTimeWords(hold.retryAt)} asks it again.`}`;
}

/**
 * Decision models: which one answers now and why, what text each is sent and to whom, the TypeSafe key, the measured
 * thresholds this release carries, and what the questions cost.
 */
export function DecisionModels() {
  const state = useDecisionModels();
  const secrets = useSecrets();
  const key = secrets.data?.secrets.find((secret) => secret.name === KEYED_DECISION_MODEL.slot);
  const [keyOpen, setKeyOpen] = useState(false);
  const stored = key?.configured === true;
  return (
    <AdminSection id="decision-models-now" nested title="Decision models"
      description="Small models that answer a yes-or-no question about a text with a probability. They write nothing.">
      <RowCard label="Decision models">
        {state.isPending ? <LoadingState label="Loading decision models" count={2} />
          : state.isError ? <ErrorState error={state.error} onRetry={() => void state.refetch()} />
          : <>
            <SettingRow setting="decision-answering" label="Answered by" note={state.data.why}
              status={state.data.thresholds.some((threshold) => threshold.inUse) ? undefined : 'Nothing in this release asks them yet.'} control={null} />
            {state.data.providers.map((provider) => (
              <SettingRow key={wordText(provider.id)} setting={`decision-${wordText(provider.id)}`}
                label={provider.label} note={provider.sends} status={`${provider.model} · ${standingWords(provider, state.data.askedAgain !== null && wordText(state.data.askedAgain) === wordText(provider.id))}`} control={null} />
            ))}
            {secrets.isPending ? <LoadingState label="Loading the TypeSafe key" count={1} />
              : secrets.isError ? <ErrorState error={secrets.error} onRetry={() => void secrets.refetch()} />
              : <SettingRow setting="decision-key" label="TypeSafe key"
              note={<>The TypeSafe key, listed under <Link to={STORED_KEYS_ADDRESS}>Connections</Link>. It is sent only to TypeSafe. While one is stored, Jev answers first.</>}
              status={key === undefined || !stored ? 'None stored' : key.readable ? `Stored · ${key.maskedValue ?? 'set'}` : 'Stored under a key this server can no longer open. Enter it again.'}
              control={<Button size="sm" onClick={() => setKeyOpen(true)}>{stored ? 'Replace TypeSafe key' : 'Add TypeSafe key'}</Button>} />}
            <SettingRow setting="decision-thresholds" label="Measured thresholds"
              note="The probability that counts as yes. Each holds only for the model, version and request it was measured with."
              details={<ul className="flex flex-col gap-s1 t-small text-ink-2">
                {state.data.thresholds.map((row) => (
                  <li key={`${questionLabel(row.use)} ${row.model}`}>
                    {questionLabel(row.use)}: {row.threshold} with {row.model}, {row.itemsPerRequest} in one request{row.requestsAtOnce === 1 ? '' : `, ${row.requestsAtOnce} requests at once`}{row.inUse ? '' : '. Not used yet'}
                  </li>
                ))}
              </ul>} control={null} />
            <SettingRow setting="decision-spend" label="Cost" note={`Since ${dateTimeWords(state.data.spend.since)}, at each provider’s list price.`}
              status={state.data.spend.rows.length === 0 ? 'No questions asked' : undefined}
              details={state.data.spend.rows.length === 0 ? undefined : <ul className="flex flex-col gap-s1 t-small text-ink-2">
                {state.data.spend.rows.map((row) => (
                  <li key={`${questionLabel(row.use)} ${row.model}`}>
                    {questionLabel(row.use)}: {formatUsd(Number(row.costUsd.toPrecision(3)))} for {row.items} asked in {row.requests} {row.requests === 1 ? 'request' : 'requests'} to {row.model}
                    {row.unmeasured === 0 ? '' : `, without the cost of ${row.unmeasured} that reported no usage`}
                  </li>
                ))}
              </ul>} control={null} />
          </>}
      </RowCard>
      <KeyDialog name={keyOpen ? KEYED_DECISION_MODEL.slot : null} replacing={stored} onClose={() => setKeyOpen(false)} />
    </AdminSection>
  );
}
