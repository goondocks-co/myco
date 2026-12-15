import type { StorageFigure, StorageSummary } from '@goondocks/myco-shared/storage-contract';
import { STORAGE_KIND_LABELS, STORAGE_UNKNOWN_WORDS } from '@goondocks/myco-shared/storage-terms';
import { storageKind, storageUnknown } from '@goondocks/myco-shared/vocabulary';
import { formatStorageBytes } from '../../../lib/format';

export const UNKNOWN = 'Unknown';

/** Why a figure is not known, said whole; a reason this dashboard does not know still says it is unknown. */
export const unknownWords = (reason: string): string => storageUnknown.has(reason) ? STORAGE_UNKNOWN_WORDS[reason] : 'This server did not say why.';

export const kindLabel = (kind: string): string => storageKind.has(kind) ? STORAGE_KIND_LABELS[kind] : kind;

export const figureWords = (figure: StorageFigure, words: (value: number) => string): string => figure.state === 'known' ? words(figure.value) : UNKNOWN;

/** The room left, which near full says more than two rounded sizes do. */
export const leftWords = (size: number, limit: number): string => size >= limit ? 'no room left' : `${formatStorageBytes(limit - size)} left`;

/** The size against its limit in one sentence, as Health says it. */
export function storageSentence({ size, limit }: StorageSummary): string {
  if (size.state === 'unknown') return limit.state === 'unknown' ? 'Its size and limit are not known.' : `Its size is not known; it can hold ${formatStorageBytes(limit.value)}.`;
  return limit.state === 'unknown' ? `It holds ${formatStorageBytes(size.value)}; its limit is not known.`
    : `It holds ${formatStorageBytes(size.value)} of ${formatStorageBytes(limit.value)}, with ${leftWords(size.value, limit.value)}.`;
}
