import { SHARING_TERMS_LEAF, SHARING_TEXT, type SharingAnswer } from '@goondocks/myco-shared/sharing';
import type { RelationalStore } from './adapters.js';
import { settingTexts, storedLeafViolation } from './settings.js';

/** This server's own terms from the setting's stored text, or null where none are set or what is stored breaks its rule. */
export function sharingTermsOf(stored: string | null | undefined): string | null {
  if (stored === null || stored === undefined || storedLeafViolation(SHARING_TERMS_LEAF, stored) !== null) return null;
  return (JSON.parse(stored) as string).trim() || null;
}

/** What this server's machines share, and its own terms. */
export const readSharing = async (db: RelationalStore): Promise<SharingAnswer> =>
  ({ text: SHARING_TEXT, terms: sharingTermsOf((await settingTexts(db, [SHARING_TERMS_LEAF])).get(SHARING_TERMS_LEAF)) });
