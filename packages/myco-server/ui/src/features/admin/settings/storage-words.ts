import type { StorageAnswer, StorageFigure } from '@goondocks/myco-shared/storage-contract';
import { STORAGE_KIND_LABELS, STORAGE_UNKNOWN_WORDS } from '@goondocks/myco-shared/storage-terms';
import { storageKind, storageUnknown } from '@goondocks/myco-shared/vocabulary';
import { formatStorageBytes } from '../../../lib/format';

export const UNKNOWN = 'Unknown';

/** Why a figure is not known, said whole; a reason this dashboard does not know still says it is unknown. */
export const unknownWords = (reason: string): string => storageUnknown.has(reason) ? STORAGE_UNKNOWN_WORDS[reason] : 'This server did not say why.';

export const kindLabel = (kind: string): string => storageKind.has(kind) ? STORAGE_KIND_LABELS[kind] : kind;

export const figureWords = (figure: StorageFigure, words: (value: number) => string): string => figure.state === 'known' ? words(figure.value) : UNKNOWN;

/** The size against its limit in one sentence, as Health says it. */
export function storageSentence({ size, limit }: StorageAnswer): string {
  if (size.state === 'unknown') return 'Its size is not known.';
  return limit.state === 'unknown' ? `It holds ${formatStorageBytes(size.value)}; its limit is not known.`
    : `It holds ${formatStorageBytes(size.value)} of ${formatStorageBytes(limit.value)}.`;
}
