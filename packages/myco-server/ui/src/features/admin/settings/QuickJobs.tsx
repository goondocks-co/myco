import { useState } from 'react';
import type {
  QuickJobs as QuickJobsFact, QuickJobsAnswerer, QuickJobsChoiceBody, QuickJobsIncluded, QuickJobsModelOption, QuickJobsProviderChoice,
} from '@goondocks/myco-shared/settings-contract';
import { Button, Input, Link, Select } from '../../../design';
import { useIsAdmin } from '../../../hooks/use-me';
import { isSettingsConflict, settingsRefusalText, useSecrets, useSettingsActions } from '../../../hooks/use-settings';
import { formatUsd } from '../../../lib/format';
import { article } from '../../../lib/quick-jobs-hold';
import { STORED_KEYS_ADDRESS } from '../../../routes/nav';
import { AdminSection, RowCard, SettingRow } from '../AdminFrame';
import type { LeafGroup } from './catalogue';
import { shortModel } from './EmbeddingSwitch';
import { KeyDialog } from './KeyDialog';
import type { LeafRow } from './wire';

/** The key quick jobs send to an address of your own. */
const ADDRESS_KEY = 'single-turn';

/** The leaves one choice of who answers writes together, each checked against the revision the choice was made on. */
const PROVIDER_LEAF = 'single_turn.provider';
const ADDRESS_LEAF = 'single_turn.base_url';
/** The leaf that names the model the included answerer, a bundled provider or an address uses. */
const MODEL_LEAF = 'single_turn.model';
const CHOICE_LEAVES = [PROVIDER_LEAF, ADDRESS_LEAF, MODEL_LEAF] as const;

/** One entry of the choice: an answerer this server names alone, or one bundled provider (`provider:<id>`). */
type Choice = Exclude<QuickJobsAnswerer, 'provider'> | `provider:${string}`;

const providerChoice = (id: string): Choice => `provider:${id}`;

/** The stored provider Myco does not offer: chosen, but no entry of the list. */
const NOT_OFFERED = '';
const NOT_OFFERED_WORDS = 'The stored provider is not one Myco offers. Choose who answers.';

/** Each answerer as the choice names it, and what it costs and needs. */
const ANSWERERS: Readonly<Record<Exclude<QuickJobsAnswerer, 'provider'>, { label: string; help: string }>> = {
  included: {
    label: 'Cloudflare (included)',
    help: 'Cloudflare’s built-in model answers. No extra key or runner is needed. Your Cloudflare plan includes some use each day; past that, a paid plan is billed and a free plan stops answering until the next day.',
  },
  address: {
    label: 'My own model address',
    help: 'A model you run or rent, such as LM Studio or OpenRouter, answers. It costs what that service charges. It needs the address, the model name, and a key if the service asks for one.',
  },
  runner: {
    label: 'A runner’s agent',
    help: 'The agent that does the rest of Myco’s work answers, on a runner. Slower, and each title is a run billed like any other agent work. It needs a ready runner.',
  },
};

/** A bundled provider as the choice names it, and what it costs and needs. */
const providerWords = (provider: QuickJobsProviderChoice) => ({
  label: provider.label,
  help: `${provider.label}’s ${provider.family} answers. Billed to your ${provider.label} API key. It needs that key, listed under Connections.`,
});

/** Where a bundled provider's key stands, in the words its row says. */
function providerKeyStatus(provider: QuickJobsProviderChoice, masked: string | null): string {
  const needs = `Quick jobs need ${article(provider.label)} ${provider.label} API key.`;
  switch (provider.key) {
    case 'ready': return `Stored · ${masked ?? 'set'}`;
    case 'subscription': return `${needs} The stored key is a subscription token.`;
    case 'not_api_key': return `${needs} The stored key is not an API key.`;
    case 'unreadable': return 'Stored under a key this server can no longer open. Enter it again.';
    case 'unknown': return `Whether ${article(provider.label)} ${provider.label} key is stored can’t be read now.`;
    case 'none': return `None stored. ${needs}`;
  }
}

/** One model as the choice lists it: its name and what its provider charges for it. */
const modelOption = (option: QuickJobsModelOption, defaultModel: string) => ({
  value: option.id,
  label: `${shortModel(option.id)}${option.id === defaultModel ? ' (default)' : ''} · ${formatUsd(option.usdPerMillionInput)} in, ${formatUsd(option.usdPerMillionOutput)} out per million tokens`,
  short: shortModel(option.id),
});

/** The chosen model's price, as the note under the choice says it: ", at $0.27 in and $0.85 out per million tokens". */
const priceOf = (answer: { model: string; models: readonly QuickJobsModelOption[] }): string | null => {
  const chosen = answer.models.find((option) => option.id === answer.model);
  return chosen === undefined ? null : `, at ${formatUsd(chosen.usdPerMillionInput)} in and ${formatUsd(chosen.usdPerMillionOutput)} out per million tokens`;
};

/** An address and its model being typed, and the revisions of every quick-jobs leaf when typing began. */
interface AddressDraft { base: string; model: string; revisions: Readonly<Record<string, number>> }

/**
 * Quick jobs: who answers session titles and summaries. One choice among the answerers this server offers, each
 * bundled provider by its name; the words under it say what that choice costs and needs, and the fields only an
 * address uses appear only for it. The server says who answers now. Every choice is one guarded write made against the
 * revisions shown when it was made: a provider or this server's own answerer on the click, an address once its address
 * and model are saved together. Until then the address is a draft and whoever answered keeps answering.
 */
export function QuickJobs({ group, rows, fact }: { group: LeafGroup; rows: ReadonlyMap<string, LeafRow>; fact: QuickJobsFact }) {
  const admin = useIsAdmin();
  const actions = useSettingsActions();
  const secrets = useSecrets();
  const [chosen, setChosen] = useState<Choice | null>(null);
  const [draft, setDraft] = useState<AddressDraft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [keyOpen, setKeyOpen] = useState<string | null>(null);
  const providerOf = (choice: Choice | typeof NOT_OFFERED): QuickJobsProviderChoice | undefined => fact.providers.find((provider) => providerChoice(provider.id) === choice);
  const wordsOf = (choice: Choice) => {
    const provider = providerOf(choice);
    return provider === undefined ? ANSWERERS[choice as keyof typeof ANSWERERS] : providerWords(provider);
  };
  const notOffered = fact.answeredBy === 'provider' && fact.hold?.reason === 'not_offered';
  const current: Choice | typeof NOT_OFFERED = fact.answeredBy !== 'provider' ? fact.answeredBy : notOffered ? NOT_OFFERED : providerChoice(fact.provider?.id ?? '');
  const shown = chosen ?? current;
  const shownProvider = providerOf(shown);
  const pending = actions.chooseQuickJobs.isPending || actions.setLeaf.isPending || actions.resetLeaf.isPending;
  /** The model the answerer shown answers with, where it is the one answering and Myco lists its models. */
  const answering: (QuickJobsIncluded & { label: string; billedTo: string }) | undefined =
    shown !== current ? undefined
      : fact.answeredBy === 'included' && fact.included !== undefined ? { ...fact.included, label: 'Cloudflare', billedTo: '' }
        : fact.answeredBy === 'provider' && fact.provider !== undefined && shownProvider !== undefined
          ? { ...fact.provider, label: shownProvider.label, billedTo: `, billed to your ${shownProvider.label} API key` } : undefined;
  const secretOf = (name: string) => secrets.data?.secrets.find((secret) => secret.name === name);
  const key = secretOf(ADDRESS_KEY);
  const stored = (leaf: string): unknown => (rows.get(leaf)?.configured === true ? rows.get(leaf)!.value : undefined);
  /** The revision of every quick-jobs leaf as this page shows it now. */
  const shownRevisions = (): Record<string, number> => Object.fromEntries(CHOICE_LEAVES.map((leaf) => [leaf, Number(rows.get(leaf)?.revision ?? 0)]));
  const fieldOf = (leaf: string) => group.leaves.find((field) => field.leaf === leaf);
  const startDraft = (): AddressDraft => ({
    base: typeof stored(ADDRESS_LEAF) === 'string' ? stored(ADDRESS_LEAF) as string : '',
    model: current === 'address' && typeof stored(MODEL_LEAF) === 'string' ? stored(MODEL_LEAF) as string : '',
    revisions: shownRevisions(),
  });
  const address = draft ?? startDraft();

  const write = (choice: QuickJobsChoiceBody, revisions: Readonly<Record<string, number>>, done: () => void) => {
    setError(null);
    actions.chooseQuickJobs.mutate({ ...choice, revisions }, {
      onSuccess: done,
      onError: (failure) => {
        // A choice made against revisions that have moved is dropped, so the page shows what is stored now.
        if (isSettingsConflict(failure)) { setChosen(null); setDraft(null); }
        setError(settingsRefusalText(failure));
      },
    });
  };

  /**
   * Stores a bundled provider, or returns quick jobs to this server's own answerer, in one write that also removes the
   * address and its model, against the revisions shown at the click. Choosing an address writes nothing: it opens the
   * address and model to type, saved together.
   */
  const choose = (next: Choice) => {
    setError(null);
    setChosen(next);
    if (next === 'address') { if (draft === null) setDraft(startDraft()); return; }
    if (next === current) { setChosen(null); return; }
    const provider = providerOf(next);
    if (provider === undefined && !CHOICE_LEAVES.some((leaf) => rows.get(leaf)?.configured === true)) return;
    write({ provider: provider?.id ?? null } as QuickJobsChoiceBody, shownRevisions(), () => { setChosen(null); setDraft(null); });
  };

  /** Saves the address and its model together, which also removes a stored provider. */
  const saveAddress = () => {
    if (address.base.trim() === '' || address.model.trim() === '') return;
    write({ address: { base_url: address.base.trim(), model: address.model.trim() } }, address.revisions, () => { setChosen(null); setDraft(null); });
  };
  const editAddress = (change: Partial<Pick<AddressDraft, 'base' | 'model'>>) => setDraft({ ...address, ...change });

  /** Stores the chosen model; choosing the default removes the stored one, so the default follows Myco's releases. */
  const chooseModel = (model: string) => {
    if (answering === undefined || model === answering.model) return;
    setError(null);
    const done = { onError: (failure: unknown) => setError(settingsRefusalText(failure)) };
    if (model === answering.defaultModel && rows.get(MODEL_LEAF)?.configured === true) actions.resetLeaf.mutate({ leaf: MODEL_LEAF }, done);
    else actions.setLeaf.mutate({ leaf: MODEL_LEAF, value: model }, done);
  };

  const status = error ?? (shown === NOT_OFFERED ? NOT_OFFERED_WORDS
    : shown === 'address' && current !== 'address'
      ? current === NOT_OFFERED ? 'Nothing answers until the address and model are saved.' : `${wordsOf(current).label} still answers until the address and model are saved.`
      : undefined);
  const options = fact.offered.flatMap((answerer) => answerer === 'provider'
    ? fact.providers.map((provider) => ({ value: providerChoice(provider.id), label: provider.label }))
    : [{ value: answerer, label: ANSWERERS[answerer].label }]);
  const addressField = fieldOf(ADDRESS_LEAF);
  const modelField = fieldOf(MODEL_LEAF);
  const unsaved = draft !== null && (address.base.trim() !== (stored(ADDRESS_LEAF) ?? '') || address.model.trim() !== (stored(MODEL_LEAF) ?? '') || current !== 'address');
  const keyName = keyOpen;
  return (
    <AdminSection id={group.id} title={group.label} description={group.note}>
      <RowCard label={group.label}>
        <SettingRow
          stacked
          setting="quick-jobs"
          label="Answered by"
          htmlFor="quick-jobs-answerer"
          note={shown === NOT_OFFERED ? undefined : <span data-quick-jobs-help={shown}>{wordsOf(shown).help}</span>}
          status={status}
          refused={error !== null || shown === NOT_OFFERED}
          control={(
            <Select
              id="quick-jobs-answerer"
              label="Answered by"
              wrap
              className="max-w-measure"
              value={shown}
              placeholder="A provider Myco doesn’t offer"
              disabled={!admin || pending}
              options={options}
              onValueChange={(value) => choose(value as Choice)}
            />
          )}
        />
        {answering !== undefined && (
          <SettingRow
            stacked
            setting="quick-jobs-model"
            label={`${answering.label} model`}
            htmlFor="quick-jobs-model"
            note={`Titles and summaries use this ${answering.label} model${answering.billedTo}${priceOf(answering) ?? ''}.`}
            control={(
              <Select
                id="quick-jobs-model"
                label={`${answering.label} model`}
                wrap
                className="max-w-measure"
                value={answering.model}
                disabled={!admin || pending}
                options={answering.models.map((option) => modelOption(option, answering.defaultModel))}
                onValueChange={chooseModel}
              />
            )}
          />
        )}
        {shownProvider !== undefined && (
          <SettingRow
            setting="quick-jobs-provider-key"
            label={`${shownProvider.label} key`}
            note={<>The {shownProvider.label} key, listed under <Link to={STORED_KEYS_ADDRESS}>Connections</Link>. It is sent only to {shownProvider.label}.</>}
            status={providerKeyStatus(shownProvider, secretOf(shownProvider.slot)?.maskedValue ?? null)}
            control={admin ? <Button size="sm" onClick={() => setKeyOpen(shownProvider.slot)}>{shownProvider.key === 'none' ? 'Add key' : 'Replace key'}</Button> : undefined}
          />
        )}
        {shown === 'address' && <>
          <SettingRow
            stacked
            setting={ADDRESS_LEAF}
            label={addressField?.label ?? 'Address'}
            htmlFor="quick-jobs-address"
            note={addressField?.note}
            control={<Input id="quick-jobs-address" aria-label={addressField?.label ?? 'Address'} className="max-w-measure" value={address.base}
              readOnly={!admin} disabled={pending} onChange={(e) => editAddress({ base: e.target.value })} />}
          />
          <SettingRow
            stacked
            setting={MODEL_LEAF}
            label={modelField?.label ?? 'Model'}
            htmlFor="quick-jobs-address-model"
            note={modelField?.note}
            control={(
              <div className="flex flex-wrap items-center gap-s2">
                <Input id="quick-jobs-address-model" aria-label={modelField?.label ?? 'Model'} className="max-w-measure" value={address.model}
                  readOnly={!admin} disabled={pending} onChange={(e) => editAddress({ model: e.target.value })} />
                {admin && (
                  <Button size="sm" disabled={pending || !unsaved || address.base.trim() === '' || address.model.trim() === ''} onClick={saveAddress}>
                    Save address and model
                  </Button>
                )}
              </div>
            )}
          />
          <SettingRow
            setting="quick-jobs-key"
            label="Key"
            note="Only if the address asks for one. It is sent only to that address."
            status={key?.configured === true ? (key.readable ? `Stored · ${key.maskedValue ?? 'set'}` : 'Stored under a key this server can no longer open. Enter it again.') : 'None stored'}
            control={admin ? <Button size="sm" onClick={() => setKeyOpen(ADDRESS_KEY)}>{key?.configured === true ? 'Replace key' : 'Add key'}</Button> : undefined}
          />
        </>}
      </RowCard>
      <KeyDialog name={keyName} replacing={keyName !== null && secretOf(keyName)?.configured === true} onClose={() => setKeyOpen(null)} />
    </AdminSection>
  );
}
