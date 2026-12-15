import type { QuickJobsHold } from '@goondocks/myco-shared/settings-contract';
import { QUICK_JOBS_ADDRESS, STORED_KEYS_ADDRESS } from '../routes/nav';

/** "an Anthropic", "a Mistral": the article a provider's name takes. */
export const article = (name: string): string => (/^[aeiou]/i.test(name) ? 'an' : 'a');

/** Why quick jobs are held, what fixes it, and where: the words every reader of a hold says. */
export interface HoldWords {
  reason: string;
  fix: string;
  to: string;
  action: string;
}

/**
 * A held quick-jobs choice in words: the reason, then the one step that ends it and where that step is taken. The
 * reason for a key names the provider; a provider Myco does not offer is chosen again.
 */
export function quickJobsHoldWords(hold: QuickJobsHold): HoldWords {
  if (hold.reason === 'not_offered') {
    return { reason: 'The stored provider is not one Myco offers.', fix: 'Choose who answers under Settings › Models.', to: QUICK_JOBS_ADDRESS, action: 'Choose who answers' };
  }
  if ('store' in hold) {
    return { reason: 'Myco can’t read all the stored keys.', fix: 'Re-enter or remove unreadable keys.', to: STORED_KEYS_ADDRESS, action: 'Open Provider keys' };
  }
  const label = hold.provider.label;
  const needs = `Quick jobs need ${article(label)} ${label} API key.`;
  const keys = { to: STORED_KEYS_ADDRESS, action: 'Open Provider keys' };
  switch (hold.reason) {
    case 'none': return { reason: needs, fix: 'Add one under Provider keys.', ...keys };
    case 'subscription': return { reason: `${needs} The stored key is a subscription token.`, fix: 'Add an API key under Provider keys.', ...keys };
    case 'not_api_key': return { reason: `${needs} The stored key is not an API key.`, fix: 'Replace it under Provider keys.', ...keys };
    case 'unreadable': return { reason: `This server can no longer open the stored ${label} key.`, fix: 'Enter it again under Provider keys.', ...keys };
    case 'unknown': return { reason: `Whether ${article(label)} ${label} key is stored can’t be read now.`, fix: 'Check Provider keys, then ask again.', ...keys };
  }
}

/** A held choice as one sentence pair: the reason and its fix. */
export const quickJobsHoldText = (hold: QuickJobsHold): string => {
  const words = quickJobsHoldWords(hold);
  return `${words.reason} ${words.fix}`;
};
