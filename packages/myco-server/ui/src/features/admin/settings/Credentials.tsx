import { useState } from 'react';
import type { ReceivedDecisionState } from '@goondocks/myco-shared/decision-contract';
import { decisionHoldWords, KEYED_DECISION_MODEL } from '@goondocks/myco-shared/decision-words';
import { SECRET_SLOTS } from '@goondocks/myco-shared/secret-slots';
import type { EmbeddingChoices, QuickJobs } from '@goondocks/myco-shared/settings-contract';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { Button, ConfirmDialog } from '../../../design';
import { permissionOf, useMe } from '../../../hooks/use-me';
import { detailedRefusalText, useSettingsActions } from '../../../hooks/use-settings';
import { quickJobsHoldWords } from '../../../lib/quick-jobs-hold';
import { useMemberNames } from '../members';
import { ConnectionRow } from './ConnectionRow';
import { KeyDialog, keyLabel } from './KeyDialog';
import type { SecretRow } from './wire';

/** Where an older link to the provider keys lands on Connections: before the first key, whether or not one is stored. */
export const CREDENTIALS_ANCHOR = 'credentials';

const USE: Readonly<Record<string, string>> = Object.fromEntries(SECRET_SLOTS.map((slot) => [slot.name, slot.alsoUsedFor === null ? 'A login for an agent on the Agents page.' : `For ${slot.alsoUsedFor}.`]));

/** Keys only an agent uses: a new one is given, and tested first, on the Agents page. */
const AGENTS_ALONE: ReadonlySet<string> = new Set(SECRET_SLOTS.filter((slot) => slot.alsoUsedFor === null).map((slot) => slot.name));

/** What a stored key is in use for now, beside agents: quick jobs, search, and decision models. */
export interface KeyUses { quickJobs: QuickJobs | null; embedding: EmbeddingChoices | null; decisions: ReceivedDecisionState | null }

export function keyUsedBy(name: string, uses: KeyUses): string[] {
  const searchProvider = uses.embedding?.selection === null || uses.embedding === null ? null
    : uses.embedding.providers.find((provider) => provider.id === uses.embedding!.selection!.provider) ?? null;
  return [
    ...((name === 'single-turn' && uses.quickJobs?.answeredBy === 'address')
      || (uses.quickJobs?.answeredBy === 'provider' && uses.quickJobs.hold === undefined
        && uses.quickJobs.providers.find((provider) => provider.id === uses.quickJobs!.provider?.id)?.slot === name)
      ? ['quick jobs'] : []),
    ...(searchProvider?.credential === name ? ['search by meaning'] : []),
    ...(name === KEYED_DECISION_MODEL.slot && uses.decisions?.answering === KEYED_DECISION_MODEL.provider
      && uses.decisions.thresholds.some((threshold) => threshold.provider === KEYED_DECISION_MODEL.provider && threshold.inUse) ? ['decision models'] : []),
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
  const hold = name !== KEYED_DECISION_MODEL.slot ? null : decisions?.providers.find((provider) => provider.id === KEYED_DECISION_MODEL.provider)?.hold ?? null;
  return hold === null ? null : `Decision models can’t use it now: ${decisionHoldWords(hold.reason)}.`;
}

/** Where a stored key stands: its masked form, who saved it when, and whether anything uses it now. */
function keyStatus(secret: SecretRow, usedBy: readonly string[], held: string | null): { words: string; tone: 'ok' | 'bad' | 'neutral' } {
  if (!secret.readable) return { words: 'Enter it again', tone: 'bad' };
  if (usedBy.length > 0) return { words: 'In use', tone: 'ok' };
  return held === null ? { words: 'Not in use', tone: 'neutral' } : { words: 'Can’t be used', tone: 'bad' };
}

/**
 * One row per key this server stores: what it is for, whether anything uses it now, and Replace and Remove.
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
        const status = keyStatus(secret, usedBy, held ?? decisionsHeld);
        const who = nameOf(secret.updatedBy);
        const saved = secret.updatedAt === null ? 'saved' : `saved ${who === null ? '' : `by ${who} `}${agoWords(secret.updatedAt, now)}`;
        return (
          <ConnectionRow
            key={secret.name}
            kind="key"
            label={keyLabel(secret.name)}
            use={USE[secret.name] ?? 'Nothing on this server reads it.'}
            status={status}
            note={<>
              <p className="t-mono">{secret.readable ? `${secret.maskedValue ?? 'Stored'} · ${saved}` : 'Stored under a key this server can no longer open. Enter it again.'}</p>
              {usedBy.length > 0 && <p>{`Used by ${usedBy.join(', ')}.`}</p>}
              {held !== null && <p data-quick-jobs-held="">{`Chosen by quick jobs, which can’t use it. ${held}`}</p>}
              {decisionsHeld !== null && <p>{decisionsHeld}</p>}
            </>}
            actions={allowed && <>
              {!AGENTS_ALONE.has(secret.name) && <Button size="sm" onClick={() => setReplacing(secret.name)}>Replace</Button>}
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
        description={removing === null ? '' : `The key is deleted from this server and can’t be shown again; to use it later, enter it again. ${removing.name === KEYED_DECISION_MODEL.slot ? 'Another decision model answers where this server has one.' : 'Work that needs this key waits until one is stored.'}`}
        confirmLabel="Remove key"
        pending={actions.deleteSecret.isPending}
        error={actions.deleteSecret.error ? detailedRefusalText(actions.deleteSecret.error) : null}
        onConfirm={() => { if (removing !== null) actions.deleteSecret.mutate({ name: removing.name }, { onSuccess: closeRemove }); }}
      />
    </>
  );
}
