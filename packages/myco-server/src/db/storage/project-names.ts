import type { RelationalStore } from '../../core/adapters.js';
import { read, rows } from '../index.js';

const named = read<[ids: string], { id: string; name: string }>({ name: 'storage.projectNames',
  sql: 'SELECT project_id AS id, name FROM projects WHERE project_id IN (SELECT value FROM json_each(?1))' });

/** The names of the Projects asked for, archived ones included; one the store no longer holds is absent. */
export async function projectNames(db: RelationalStore, ids: readonly string[]): Promise<ReadonlyMap<string, string>> {
  return ids.length === 0 ? new Map() : new Map((await rows(db, named.bind(JSON.stringify(ids)))).map(({ id, name }) => [id, name]));
}
