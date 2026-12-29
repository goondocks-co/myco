import type { SearchResult } from '../../hooks/use-search';
import { sporeTypeWord } from '../knowledge/words';

/** A session the capture never titled is named by the end of its id; the reader gets what it says instead. */
const ID_TITLE = /^Session [\w-]{6}$/;

/** A hit's headline and its second line: a spore by its line and type, a plan or session by its title and what it says, a turn by what it says. */
export function hitWords(hit: SearchResult): { headline: string; detail: string | null; chip: string | null } {
  const preview = hit.preview.trim();
  const title = hit.title.trim();
  if (hit.type === 'spore') return { headline: preview === '' ? `${sporeTypeWord(hit.observation_type ?? 'spore')} spore` : preview, detail: null, chip: sporeTypeWord(hit.observation_type ?? 'spore') };
  if (hit.type === 'session' && (title === '' || ID_TITLE.test(title))) return { headline: preview === '' ? 'Untitled session' : preview, detail: null, chip: null };
  if (hit.type === 'plan' || hit.type === 'session') return { headline: title, detail: preview === '' || preview === title ? null : preview, chip: null };
  return { headline: preview === '' ? title : preview, detail: null, chip: null };
}
