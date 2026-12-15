import { RUNNER_PAYER_LABELS, runnerFallbackSince, runnerFallbackWords } from '@goondocks/myco-shared/runner-fleet';
import { useState } from 'react';
import type { ReceivedDecisionState } from '@goondocks/myco-shared/decision-contract';
import { decisionHoldWords } from '@goondocks/myco-shared/decision-words';
import { HARNESS_CREDENTIALS, type HarnessCredentialKind } from '@goondocks/myco-shared/harness-providers';
import { harnessesReading, SECRET_SLOTS, slotUse, type SecretSlotName } from '@goondocks/myco-shared/secret-slots';
import type { EmbeddingChoices, QuickJobs } from '@goondocks/myco-shared/settings-contract';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { Button, ConfirmDialog } from '../../../design';
import { permissionOf, useMe } from '../../../hooks/use-me';
import { settingsRefusalText, useSettingsActions } from '../../../hooks/use-settings';
import type { AgentPayersAnswer } from '../../../hooks/use-fleet';
import { harnessLabel } from '../../../lib/harness';
import { quickJobsHoldWords } from '../../../lib/quick-jobs-hold';
import { useMemberNames } from '../members';
import { ConnectionRow } from './ConnectionRow';
import { KeyDialog, keyLabel } from './KeyDialog';
import type { SecretRow } from './wire';

/** Where an older link to the provider keys lands on Connections: before the first key, whether or not one is stored. */
export const CREDENTIALS_ANCHOR = 'credentials';

const USE: Readonly<Record<string, string>> = Object.fromEntries(SECRET_SLOTS.map((slot) => [slot.name, slotUse(slot, harnessLabel)]));

const KIND_WORDS: Readonly<Record<HarnessCredentialKind, string>> = {
  subscription: 'Subscription token: draws on that subscription.',
  'api-key': 'API key: billed to the API account, including any monthly credit.',
};

/** The kinds of key the agents reading a slot can use. */
const acceptedKinds = (name: string): HarnessCredentialKind[] =>
  [...new Set(harnessesReading(name as SecretSlotName).flatMap((agent): readonly HarnessCredentialKind[] => HARNESS_CREDENTIALS[agent]?.accepts ?? ['api-key']))];

/**
 * What kind of key is stored, where the agents reading it can tell kinds apart, or that none of them can use this kind.
 * Null where the kind changes nothing.
 */
export function keyKindWords(name: string, kind: HarnessCredentialKind | null): string | null {
  const accepted = acceptedKinds(name);
  if (kind === null || accepted.length === 0) return null;
  if (!accepted.includes(kind)) return `${kind === 'subscription' ? 'Subscription token' : 'API key'}: ${harnessesReading(name as SecretSlotName).map(harnessLabel).join(' and ')} can’t use this kind of key.`;
  return accepted.length > 1 ? KIND_WORDS[kind] : null;
}

/** What a stored key is in use for now: the runners that chose it for an agent reading it, quick jobs, search, and decision models. */
export interface KeyUses { payers: AgentPayersAnswer['agents']; quickJobs: QuickJobs | null; embedding: EmbeddingChoices | null; decisions: ReceivedDecisionState | null }

/** The slot and provider of the decision model that answers with a stored key. */
const DECISION_KEY = { slot: 'typesafe', provider: 'jev' } as const;

export function keyUsedBy(name: string, uses: KeyUses): string[] {
  const agents = harnessesReading(name as SecretSlotName);
  const runners = uses.payers.filter((entry) => agents.includes(entry.agent)).flatMap((entry) =>
    entry.runners.filter((runner) => runner.choice === 'stored' || runner.choice === 'stored-first').map((runner) => `${runner.name} (${harnessLabel(entry.agent)})`));
  const searchProvider = uses.embedding?.selection === null || uses.embedding === null ? null
    : uses.embedding.providers.find((provider) => provider.id === uses.embedding!.selection!.provider) ?? null;
  return [
    ...runners,
    ...((name === 'single-turn' && uses.quickJobs?.answeredBy === 'address')
      || (uses.quickJobs?.answeredBy === 'provider' && uses.quickJobs.hold === undefined
        && uses.quickJobs.providers.find((provider) => provider.id === uses.quickJobs!.provider?.id)?.slot === name)
      ? ['quick jobs'] : []),
    ...(searchProvider?.credential === name ? ['search by meaning'] : []),
    ...(name === DECISION_KEY.slot && uses.decisions?.answering === DECISION_KEY.provider
      && uses.decisions.thresholds.some((threshold) => threshold.provider === DECISION_KEY.provider && threshold.inUse) ? ['decision models'] : []),
  ];
}

/** Why quick jobs, which chose this key's provider, cannot use the key stored here; null where they can or chose none. */
export function quickJobsHeldOn(name: string, quickJobs: QuickJobs | null): string | null {
  const hold = quickJobs?.answeredBy === 'provider' ? quickJobs.hold : undefined;
  if (hold === undefined || !('provider' in hold)) return null;
  return quickJobs!.providers.find((provider) => provider.id === hold.provider.id)?.slot === name ? quickJobsHoldWords(hold).reason : null;
}

/** Why decision models cannot use the key stored here; null where they can or it is not theirs. */
export function decisionHeldOn(name: string, decisions: ReceivedDecisionState | null): string | null {
  const hold = name !== DECISION_KEY.slot ? null : decisions?.providers.find((provider) => provider.id === DECISION_KEY.provider)?.hold ?? null;
  return hold === null ? null : `Decision models can’t use it now: ${decisionHoldWords(hold.reason)}.`;
}

/** Where a stored key stands: its masked form, who saved it when, and whether anything uses it now. */
function keyStatus(secret: SecretRow, usedBy: readonly string[], held: string | null): { words: string; tone: 'ok' | 'bad' | 'neutral' } {
  if (!secret.readable) return { words: 'Enter it again', tone: 'bad' };
  if (usedBy.length > 0) return { words: 'In use', tone: 'ok' };
  return held === null ? { words: 'Not in use', tone: 'neutral' } : { words: 'Can’t be used', tone: 'bad' };
}

/**
 * One row per key this server stores: what it is for, its kind, whether anything uses it now, and Replace and Remove.
 * The key itself is never shown, only its first and last characters.
 */
export function KeyRows({ secrets, uses }: { secrets: readonly SecretRow[]; uses: KeyUses }) {
  const allowed = permissionOf(useMe().data, 'keys').allowed;
  const actions = useSettingsActions();
  const nameOf = useMemberNames();
  const [replacing, setReplacing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<SecretRow | null>(null);
  const closeRemove = () => { setRemoving(null); actions.deleteSecret.reset(); };
  const now = Date.now();
  const stored = secrets.filter((secret) => secret.configured);
  return (
    <>
      {stored.map((secret) => {
        const usedBy = keyUsedBy(secret.name, uses);
        const held = quickJobsHeldOn(secret.name, uses.quickJobs);
        const decisionsHeld = decisionHeldOn(secret.name, uses.decisions);
        const agents = harnessesReading(secret.name as SecretSlotName);
        const failure = uses.payers.find(entry => agents.includes(entry.agent) && entry.storedFailure !== undefined)?.storedFailure;
        const fallback = uses.payers.flatMap(entry => entry.fallbacks ?? []).find(notice => notice.slot === secret.name);
        const status = failure === 'out_of_credit' ? { words: 'Out of credit', tone: 'neutral' as const }
          : failure === 'invalid_key' ? { words: 'Rejected', tone: 'bad' as const } : keyStatus(secret, usedBy, held ?? decisionsHeld);
        const who = nameOf(secret.updatedBy);
        const saved = secret.updatedAt === null ? 'saved' : `saved ${who === null ? '' : `by ${who} `}${agoWords(secret.updatedAt, now)}`;
        const kind = keyKindWords(secret.name, secret.kind);
        return (
          <ConnectionRow
            key={secret.name}
            kind="key"
            label={keyLabel(secret.name)}
            use={USE[secret.name] ?? 'Nothing on this server reads it.'}
            status={status}
            note={<>
              <p className="t-mono">{secret.readable ? `${secret.maskedValue ?? 'Stored'} · ${saved}` : 'Stored under a key this server can no longer open. Enter it again.'}</p>
              {kind !== null && <p data-key-kind={secret.kind}>{kind}</p>}
              {fallback !== undefined && <p>Since {runnerFallbackSince(fallback.since)}. {runnerFallbackWords(fallback.reason, fallback.slot)}</p>}
              {usedBy.length > 0 && <p>{`${fallback === undefined ? 'Used' : 'Chosen'} by ${usedBy.join(', ')}.`}</p>}
              {held !== null && <p data-quick-jobs-held="">{`Chosen by quick jobs, which can’t use it. ${held}`}</p>}
              {decisionsHeld !== null && <p>{decisionsHeld}</p>}
            </>}
            actions={allowed && <>
              <Button size="sm" onClick={() => setReplacing(secret.name)}>Replace</Button>
              <Button size="sm" variant="ghost" onClick={() => setRemoving(secret)}>Remove</Button>
            </>}
          />
        );
      })}
      <KeyDialog name={replacing} replacing onClose={() => setReplacing(null)} />
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => { if (!open) closeRemove(); }}
        title={`Remove the ${removing === null ? '' : keyLabel(removing.name)}?`}
        description={removing === null ? '' : `The key is deleted from this server and can’t be shown again; to use it later, enter it again. ${removing.name === DECISION_KEY.slot ? 'Another decision model answers where this server has one.' : 'Work that needs this key waits until one is stored.'}${harnessesReading(removing.name as SecretSlotName).length === 0 ? '' : ` A runner set to “${RUNNER_PAYER_LABELS['stored-first']}” that is signed in itself carries on with its own sign-in, billed to the account it signed in with; one that isn’t signed in waits too.`}`}
        confirmLabel="Remove key"
        pending={actions.deleteSecret.isPending}
        error={actions.deleteSecret.error ? settingsRefusalText(actions.deleteSecret.error) : null}
        onConfirm={() => { if (removing !== null) actions.deleteSecret.mutate({ name: removing.name }, { onSuccess: closeRemove }); }}
      />
    </>
  );
}
