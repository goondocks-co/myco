import type { RelationalStore } from '../../core/adapters.js';
import { first, read, write, type BindValue } from '../index.js';
import { projectRemoteName } from './project-remote-name.js';

type Row = Readonly<Record<string, unknown>>;

/** One carried binding can take each canonical key. An explicit canonical binding in the artifact holds it first. */
export function carriedProjectRemoteNames(rows: readonly Row[]): ReadonlyMap<string, string> {
  const held = new Set(rows.map(row => row.remote));
  const names = new Map<string, string>();
  for (const row of rows) {
    if (typeof row.remote !== 'string') continue;
    const canonical = projectRemoteName(row.remote);
    if (held.has(canonical)) continue;
    names.set(row.remote, canonical);
    held.add(canonical);
  }
  return names;
}

const restore = write<[original: string, canonical: string, project: BindValue, seen: BindValue, binder: BindValue], { rowid: number }>({
  name: 'storage.restoreProjectRemote',
  sql: `INSERT OR IGNORE INTO project_remotes (remote,project_id,first_seen_at,bound_by)
    SELECT CASE WHEN EXISTS (SELECT 1 FROM project_remotes WHERE remote=?1)
      OR EXISTS (SELECT 1 FROM project_remotes WHERE remote=?2 AND project_id<>?3)
      THEN ?1 ELSE ?2 END,?3,?4,?5 RETURNING rowid`,
});

/** An additive restore keeps the original binding when the canonical name belongs to another Project. */
export const restoreProjectRemote = (row: Row, original: string, canonical: string) =>
  restore.bind(original, canonical, row.project_id as BindValue, row.first_seen_at as BindValue, (row.bound_by ?? null) as BindValue);

const held = read<[remotes: string], { n: number }>({
  name: 'storage.restoredProjectRemotes',
  sql: `SELECT COUNT(*) AS n FROM json_each(?1) j
    WHERE EXISTS (SELECT 1 FROM project_remotes WHERE remote=json_extract(j.value,'$.remote'))
       OR EXISTS (SELECT 1 FROM project_remotes
         WHERE remote=json_extract(j.value,'$.canonical') AND project_id=json_extract(j.value,'$.project'))`,
});

/** A replay or tally recognizes the original key or the canonical key this artifact could bind to that Project. */
export async function heldProjectRemoteCount(db: RelationalStore, rows: readonly Row[], names: ReadonlyMap<string, string>): Promise<number> {
  return (await first(db, held.bind(JSON.stringify(rows.map(row => ({
    remote: row.remote, canonical: names.get(row.remote as string), project: row.project_id,
  }))))))?.n ?? 0;
}
