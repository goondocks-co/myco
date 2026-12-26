import { planStatus, type PlanStatus } from '@goondocks/myco-shared/member-protocol';
/**
 * Knowledge's words: every label the stream, the article, the board and a
 * plan's page show, in the reader's vocabulary. A spore reads by its one line,
 * a status by what it means for the reader, and whoever wrote a spore by name,
 * never by id.
 */
import { OBSERVATION_TYPES } from '@goondocks/myco-shared/member-protocol';
import type { FilterDefinition, SelectOption, Tone } from '../../design';
import { count, sporeTypeWord } from '../today/words';
import { dayWords } from '@goondocks/myco-shared/time-words';

export { count, dayHeading, sporeTypeWord } from '../today/words';

/** The spore types the harness writes, in the order the facets and filters offer them: the one list the Deployment accepts. */
export const SPORE_TYPES = OBSERVATION_TYPES;

/** A spore type in the plural, as a facet row reads: "Decisions", "Fixes". */
export function sporeTypePlural(type: string): string {
  return SPORE_TYPE_PLURALS[type] ?? `${sporeTypeWord(type)}s`;
}

const SPORE_TYPE_PLURALS: Readonly<Record<string, string>> = {
  bug_fix: 'Fixes',
  discovery: 'Discoveries',
  wisdom: 'Wisdom',
  architecture: 'Architecture',
  'cross-cutting': 'Cross-cutting',
};

/** The statuses a spore moves through, as the reader names them. */
export const SPORE_STATUS_WORDS: Readonly<Record<string, string>> = {
  active: 'Current',
  superseded: 'Replaced',
  consolidated: 'Merged',
  obsolete: 'Retired',
};

/** A spore's status in a word. */
export function sporeStatusWord(status: string): string {
  return SPORE_STATUS_WORDS[status] ?? sporeTypeWord(status);
}

/** A spore's state in a word: its status, and that its text was erased. */
export function sporeStateWord(spore: { status: string; erasedAt?: number | null }): string {
  if (spore.erasedAt == null) return sporeStatusWord(spore.status);
  return spore.status === RETIRED_SPORE_STATUS ? 'Erased' : `${sporeStatusWord(spore.status)}, erased`;
}

/** A status other than current is a state the reader must notice before trusting the spore. */
export function sporeStatusTone(status: string): Tone {
  return status === 'superseded' ? 'warn' : 'neutral';
}

/** The status the stream opens on: what the projects hold true now. */
export const DEFAULT_SPORE_STATUS = 'active';

/** The status of a spore retired with nothing in its place: the one a person may restore. */
export const RETIRED_SPORE_STATUS = 'obsolete';

/** The status filter: current first, every other status one pick away. */
export const SPORE_STATUS_FILTER: FilterDefinition = {
  key: 'status',
  label: 'Status',
  options: [
    { value: 'active', label: 'Current' },
    { value: 'superseded', label: 'Replaced' },
    { value: 'consolidated', label: 'Merged' },
    { value: 'obsolete', label: 'Retired' },
    { value: 'all', label: 'Any status', short: 'Any status' },
  ],
};

/** The observation or saved day, within a recent period or any time. */
export const SPORE_WINDOW_FILTER: FilterDefinition = {
  key: 'window',
  label: 'Date',
  options: [
    { value: 'all', label: 'Any date', short: 'Any time' },
    { value: 'week', label: 'Dated in the past 7 days', short: 'Past 7 days' },
    { value: 'month', label: 'Dated in the past 30 days', short: 'Past 30 days' },
  ],
};

/** The first instant a window covers, on a day boundary so it holds still while the day lasts; null for any time. */
export function windowSince(window: string, now: number): number | null {
  const days = window === 'week' ? 6 : window === 'month' ? 29 : null;
  if (days === null) return null;
  // Whole UTC days, so the stream's count is the one Myco keeps by day.
  const today = Math.floor(now / DAY_MS) * DAY_MS;
  return today - days * DAY_MS;
}

const DAY_MS = 86_400_000;

/** The type filter, for a screen too narrow for the facet list: each type the match holds, with its count, and the one picked. */
export function typeFilter(facets: Readonly<Record<string, number>> | undefined, picked: string): FilterDefinition {
  const options: SelectOption[] = typeFacetRows(facets).filter(({ type, n }) => n === undefined || n > 0 || type === picked).map(({ type, n }) => ({ value: type, label: n === undefined ? sporeTypePlural(type) : `${sporeTypePlural(type)} (${n.toLocaleString()})`, short: sporeTypePlural(type) }));
  return { key: 'type', label: 'Type', options: [{ value: 'all', label: 'Every type', short: 'Type' }, ...options] };
}

/** The types the facet list names: the known ones in their order, then any other the server counted, each with its count when known. */
export function typeFacetRows(facets: Readonly<Record<string, number>> | undefined): Array<{ type: string; n: number | undefined }> {
  const known: readonly string[] = SPORE_TYPES;
  const extra = Object.keys(facets ?? {}).filter((type) => !known.includes(type)).sort();
  return [...known, ...extra].map((type) => ({ type, n: facets === undefined ? undefined : facets[type] ?? 0 }));
}

/** How a spore came to be, when it was written from others: "Rewritten from 1 spore", "Merged from 3 spores"; null for one saved as it is. */
export function sporeOriginWords(spore: { sources?: number }): string | null {
  const sources = spore.sources ?? 0;
  if (sources === 0) return null;
  return `${sources === 1 ? 'Rewritten' : 'Merged'} from ${count(sources, 'spore')}`;
}

/** Why a project's prompts bring back no spores yet: Myco starts once the minimum of them can be searched by meaning. */
export function promptMemoryWords(memory: { spores: number; minimum: number }): string {
  return `Myco starts bringing spores into your agents’ prompts once ${memory.minimum.toLocaleString()} of them are ready to search. ${memory.spores === 0 ? 'None are' : memory.spores === 1 ? '1 is' : `${memory.spores.toLocaleString()} are`} ready so far.`;
}

/** A retained observation date, or the saved date when no observation is stored. */
export function sporeDate(spore: { createdAt: number; observedAt?: number | null }): { label: 'Saved' | 'Observed'; at: number } {
  return spore.observedAt == null ? { label: 'Saved', at: spore.createdAt } : { label: 'Observed', at: spore.observedAt };
}

/** The agent line, or the type and its labelled date. */
export function sporeHeadline(spore: { agentLine: string | null; observationType: string; createdAt: number; observedAt?: number | null }, now: number): { text: string; lined: boolean } {
  const line = spore.agentLine?.trim() ?? '';
  if (line !== '') return { text: line, lined: true };
  const date = sporeDate(spore);
  return { text: `${sporeTypeWord(spore.observationType)} ${date.label.toLowerCase()} ${dayWords(date.at, now)}`, lined: false };
}

/** The first line of a spore's body, without its Markdown marker: what a spore without its one line shows under its headline. */
export function firstLine(content: string): string {
  const line = content.split('\n').map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  return line.replace(/^[#>\-*\s]+/, '');
}

/** Tags are stored as a JSON array or as a comma list; both read as the same set. */
export function sporeTags(tags: string | null): string[] {
  if (tags === null || tags.trim() === '') return [];
  if (tags.trim().startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(tags);
      if (Array.isArray(parsed)) return parsed.map((t) => String(t).trim()).filter((t) => t.length > 0);
    } catch {
      // A malformed array falls through to the comma reading.
    }
  }
  return tags.split(',').map((t) => t.trim()).filter((t) => t.length > 0);
}

/** What wrote a spore, by the kind the server names: one of Myco's runs, a member, Myco 1.4 before an import, or an access key. */
export type SporeAuthor =
  | { kind: 'run'; runId: string }
  | { kind: 'member'; memberId: string }
  | { kind: 'imported' }
  | { kind: 'key' }
  | { kind: 'unknown' };

/** The writer of a spore from its `author` and the `authorKind` the server read it as. */
export function sporeAuthor(spore: { author: string | null; authorKind?: 'run' | 'member' | 'imported' | 'grant' | null }): SporeAuthor {
  const { author, authorKind } = spore;
  if (author === null || author === '' || authorKind == null) return { kind: 'unknown' };
  switch (authorKind) {
    case 'run': return { kind: 'run', runId: author };
    case 'member': return { kind: 'member', memberId: author };
    case 'imported': return { kind: 'imported' };
    case 'grant': return { kind: 'key' };
  }
}

/** How a spore imported from Myco 1.4 reads where its writer is named. */
export const IMPORTED_AUTHOR_WORDS = 'Imported from Myco 1.4';

/** The plan statuses in the order the board lays out its columns. */
const rank: Record<PlanStatus, number> = { in_progress: 0, active: 1, completed: 2, abandoned: 3 };
export const PLAN_COLUMNS = [...planStatus.values].sort((a, b) => rank[a] - rank[b]);
export type { PlanStatus };

/** A plan's status as the reader names it. */
export const PLAN_STATUS_WORDS: Readonly<Record<PlanStatus, string>> = {
  in_progress: 'In progress',
  active: 'Open',
  completed: 'Done',
  abandoned: 'Abandoned',
};

export function planStatusWord(status: string): string {
  const decoded = planStatus.decode(status);
  return typeof decoded === 'string' ? PLAN_STATUS_WORDS[decoded] : decoded.text;
}

/** A plan's state as the reader names it: an abandoned plan a later plan carries on is Superseded. */
export function planStateWord(plan: { status: string; supersededBy?: { planKey: string } | null }): string {
  return plan.status === planStatus.key.abandoned && plan.supersededBy != null ? 'Superseded' : planStatusWord(plan.status);
}

/** The later plan that replaced this one, by its title. */
export function supersedingTitle(superseding: { title: string | null }): string {
  return superseding.title === null || superseding.title.trim() === '' ? 'a later plan' : superseding.title;
}

/** In progress is the one plan state the reader acts on; the rest are quiet. */
export function planStatusTone(status: string): Tone {
  return status === planStatus.key.in_progress ? 'ok' : 'neutral';
}

/** The checked and total items behind a `checked/total` progress, or null for a plan with no task list. */
export function progressParts(progress: string | null): { checked: number; total: number } | null {
  if (progress === null) return null;
  const match = /^(\d+)\/(\d+)$/.exec(progress);
  if (match === null) return null;
  const total = Number(match[2]);
  return total > 0 ? { checked: Number(match[1]), total } : null;
}

/** A plan's progress in words: "2 of 3 done", or null for a plan with no task list or progress not yet counted. */
export function progressWords(progress: string | null): string | null {
  const parts = progressParts(progress);
  return parts === null ? null : `${parts.checked} of ${count(parts.total, 'item')} done`;
}

/** What a list says when a search's cap cut it short. */
export function capNote(cap: number): string {
  return `The ${cap} best matches. Add words or a filter to narrow them.`;
}

/** A plan's heading: its title, or "Untitled plan". */
export function planTitle(plan: { title: string | null }): string {
  const title = plan.title?.trim() ?? '';
  return title === '' ? 'Untitled plan' : title;
}
