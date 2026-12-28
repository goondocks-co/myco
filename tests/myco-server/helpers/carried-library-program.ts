/**
 * Serves a volume with the SQLite library and extension it is handed, as a released binary does, and prints what
 * answered. A process of its own: SQLite's library is chosen once, by the first connection a process opens.
 */
import { Database } from 'bun:sqlite';
import { createBunHandler } from '@myco-server-worker/entry/bun.js';

const [databasePath, blobDir, library, vec0] = process.argv.slice(2) as [string, string, string, string];
const handler = await createBunHandler({ databasePath, blobDir, header: 'x-forwarded-for', uiAssets: {}, native: { library, vec0 }, wakeLoop: false });
const health = (await handler.fetch(new Request('https://s/health'))).status;
const sqlite = new Database(':memory:');
sqlite.loadExtension(vec0);
const { source } = sqlite.query('SELECT sqlite_source_id() AS source').get() as { source: string };
const { distance } = sqlite.query("SELECT vec_distance_cosine('[1,0]','[0,1]') AS distance").get() as { distance: number };
sqlite.close();
await handler.close();
console.log(JSON.stringify({ health, source, distance }));
