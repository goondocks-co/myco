import type { RelationalStore } from '../../core/adapters.js';
import { assertion, commit, first, read, refusalCode, refused, write, type Bound } from '../index.js';

const KEY = 'write_batch_proof';
const STOPPED = refusalCode('write_batch_stopped');
const mark = write<[]>({ name: 'meta.batchProofMark', sql: `INSERT OR REPLACE INTO schema_meta(key,value) VALUES ('${KEY}','1')` });
const stop = assertion<[]>({ name: 'meta.batchProofStop', refusal: STOPPED, when: '0' });
const marked = read<[], { value: string }>({ name: 'meta.batchProofMarked', sql: `SELECT value FROM schema_meta WHERE key='${KEY}'` });
const clear = write<[]>({ name: 'meta.batchProofClear', sql: `DELETE FROM schema_meta WHERE key='${KEY}'` });

/**
 * Whether `db` undoes a whole batch when one of its statements stops it, shown by a batch that writes a mark and then
 * stops. `held` comes first in the batch, so only the operation that holds the store asks. A mark that stayed is removed.
 */
export async function writesTogether(db: RelationalStore, held: Bound): Promise<boolean> {
  let stopped = false;
  try { await commit(db, held, mark.bind(), stop.bind()); }
  catch (error) {
    if (!refused(error, STOPPED)) throw error;
    stopped = true;
  }
  const kept = await first(db, marked.bind()) !== null;
  if (kept) await commit(db, clear.bind());
  return stopped && !kept;
}
