import { comparePackRows, packRowKey, type SessionPackRow } from '../../core/session-pack-codec.js';
import type { RelationalStore } from '../../core/adapters.js';
import { read, readSet } from '../index.js';
import type { SessionPack } from './session-packs.js';

const PAGE = 512;

type RowKey = [owner: string] | [owner: string, kind: string, name: string];
type Source = [project: string, session: string, generation: number];
type TotalsAfter = [...Source, after: string | null];
type EntriesAfter = [...Source, after: string | null, afterKind: string | null, afterName: string | null];
type EntriesThrough = [...EntriesAfter, through: string, throughKind: string, throughName: string];
interface Total { owner: string; files: string | null; named: string | null }
interface Entry { owner: string; kind: string; name: string; n: string | null; failed: string | null; at: string | null; text: string | null }

const integer = (column: string) => `CASE WHEN typeof(${column})='integer' THEN CAST(${column} AS TEXT) END AS ${column}`;
const source = 'project_id=?1 AND session_id=?2 AND generation=?3';
const totalsSql = (end: string) => `SELECT owner,${integer('files')},${integer('named')} FROM session_turn_totals WHERE ${source}
    AND owner>=COALESCE(?4,'') AND (?4 IS NULL OR owner>?4) ${end} ORDER BY owner LIMIT ${PAGE}`;
const totalsAfter = read<TotalsAfter, Total>({ name: 'sessionPacks.totalsAfter', sql: totalsSql('') });
const totalsThrough = read<[...TotalsAfter, through: string], Total>({
  name: 'sessionPacks.totalsThrough', sql: totalsSql('AND owner<=?5'),
});
const entriesSql = (end: string) => `SELECT owner,kind,name,${integer('n')},${integer('failed')},${integer('at')},text
    FROM session_turn_entries WHERE ${source}
    AND (owner,kind,name)>=(COALESCE(?4,''),COALESCE(?5,''),COALESCE(?6,''))
    AND (?5 IS NULL OR (owner,kind,name)>(?4,?5,?6)) ${end} ORDER BY owner,kind,name LIMIT ${PAGE}`;
const entriesAfter = read<EntriesAfter, Entry>({ name: 'sessionPacks.entriesAfter', sql: entriesSql('') });
const entriesBeforeOwner = read<[...EntriesAfter, through: string], Entry>({
  name: 'sessionPacks.entriesBeforeOwner', sql: entriesSql('AND owner<?7'),
});
const entriesThrough = read<EntriesThrough, Entry>({
  name: 'sessionPacks.entriesThrough', sql: entriesSql('AND (owner,kind,name)<=(?7,?8,?9)'),
});

const value = (stored: string | null) => stored === null ? NaN : Number(stored);
const total = (r: Total): SessionPackRow => ['t', r.owner, value(r.files), value(r.named)];
const entry = (r: Entry): SessionPackRow => ['e', r.owner, r.kind, r.name, value(r.n), value(r.failed), value(r.at), r.text];

export function readPackKey(serialized: string): RowKey {
  const key: unknown = JSON.parse(serialized);
  if (!Array.isArray(key) || !key.every(item => typeof item === 'string')) throw new Error('session_pack_invalid_key');
  if (key.length === 1) return [key[0]];
  if (key.length === 3) return [key[0], key[1], key[2]];
  throw new Error('session_pack_invalid_key');
}

export function packCursor(pack: SessionPack): RowKey | null {
  if (pack.after_owner === null) return null;
  return pack.after_kind === null ? [pack.after_owner] : [pack.after_owner, pack.after_kind, pack.after_name!];
}

/** Reads a canonical prefix common to both keysets. Neither table can hide a row behind the other's page limit. */
export async function packRowsBetween(db: RelationalStore, pack: SessionPack, after: RowKey | null, through?: RowKey) {
  const identity: Source = [pack.project_id, pack.session_id, pack.generation];
  const start: EntriesAfter = [...identity, after?.[0] ?? null, after?.[1] ?? null, after?.[2] ?? null];
  const totalRange: TotalsAfter = [...identity, start[3]];
  const [totals, entries] = await readSet(db,
    through === undefined ? totalsAfter.bind(...totalRange) : totalsThrough.bind(...totalRange, through[0]),
    through === undefined ? entriesAfter.bind(...start)
      : through.length === 1 ? entriesBeforeOwner.bind(...start, through[0]) : entriesThrough.bind(...start, ...through));
  const merged = [...totals.map(total), ...entries.map(entry)].sort(comparePackRows);
  const page = merged.slice(0, PAGE);
  const last = page.at(-1);
  const lastKey = last === undefined ? null : packRowKey(last);
  return { rows: page, next: lastKey === null ? null : readPackKey(lastKey),
    more: merged.length >= PAGE && lastKey !== JSON.stringify(through) };
}
