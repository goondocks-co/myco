import { createRequire } from 'node:module';
import { inspect } from 'node:util';
import path from 'node:path';
import { once } from 'node:events';

const require = createRequire(process.argv[2]);
const { unstable_DevEnv, unstable_splitSqlQuery } = require('wrangler');
const workers = new Map();
const observations = new Map();
const DISCONNECT_DISPOSAL_TIMEOUT_MS = 10_000;

async function command(message) {
  const { id, op, tag, config, persist, vars } = message;
  try {
    if (op === 'start') {
      const records=[];
      observations.set(tag,records);
      const bindings = Object.fromEntries(Object.entries(vars).map(([name, value]) => [name, { type: 'plain_text', value }]));
      const dev = new unstable_DevEnv();
      dev.on('error', error => console.error(inspect(error, { depth: 8 })));
      const loaded = once(dev, 'reloadComplete');
      const [worker] = await Promise.all([dev.startWorker({
        config, bindings,
        build: { tsconfig: path.resolve(path.dirname(process.argv[2]), '..', '..', 'tsconfig.json') },
        dev: {
          remote: false, watch: false, registry: undefined, inspector: false,
          server: { hostname: '127.0.0.1', port: 0 }, persist,
          logLevel: 'debug', testScheduled: true,
          structuredLogsHandler: log => {
            console.log(JSON.stringify(log));
            if(typeof log.message==='string'&&log.message.startsWith('{')){
              let record;
              try{record=JSON.parse(log.message);}catch(error){if(log.message.includes('view_read_'))throw error;return;}
              if(record!==null&&typeof record==='object'&&typeof record.kind==='string'&&record.kind.startsWith('view_read_'))records.push(record);
            }
          },
        },
      }).then(worker => { workers.set(tag, worker); return worker; }), loaded]);
      const runtime = worker.raw.runtimes.find(runtime => runtime.mf !== undefined);
      if (!runtime?.mf) throw new Error('Wrangler provided no local UserWorker runtime');
      const url = (await runtime.mf.ready).origin;
      // Binding reloads must preserve the listener advertised to callback work.
      const setOptions = runtime.mf.setOptions.bind(runtime.mf);
      runtime.mf.setOptions = options => setOptions({ ...options, port: Number(new URL(url).port) });
      const [, reloaded] = await Promise.all([
        worker.patchConfig({ bindings: { ...bindings, MYCO_ORIGIN: { type: 'plain_text', value: url } } }),
        once(dev, 'reloadComplete'),
      ]);
      const currentUrl = (await runtime.mf.ready).origin;
      if (currentUrl !== url) throw new Error(`UserWorker listener changed from its configured origin ${url} to ${currentUrl}`);
      process.send({ id, url: currentUrl, headers: reloaded[0].proxyData.headers });
    } else if(op==='read-trace'){
      if(!workers.has(tag)||!observations.has(tag))throw new Error(`No observed Worker for ${tag}`);
      await new Promise(resolve=>setImmediate(resolve));
      process.send({id,records:observations.get(tag).splice(0)});
    } else if(op==='alarm'||op==='embedding'||op==='release'){
      const worker=workers.get(tag),mf=worker?.raw.runtimes.find(runtime=>runtime.mf!==undefined)?.mf;
      if(!mf)throw new Error(`No live clock runtime for ${tag}`);
      if(typeof message.clockName!=='string')throw new Error('The clock name is required');
      const namespace=await mf.getDurableObjectNamespace('CLOCK');
      const clock=namespace.get(namespace.idFromName(message.clockName));
      if(op==='alarm')await clock.observeAlarm(message.at);
      else if(op==='release')await clock.observeRelease();
      else {if(typeof message.projectId!=='string')throw new Error('Embedding fixture requires a Project');await clock.observeEmbedding(message.projectId);}
      process.send({id});
    } else if (op === 'sql') {
      const worker = workers.get(tag);
      const mf = worker?.raw.runtimes.find(runtime => runtime.mf !== undefined)?.mf;
      if (!mf) throw new Error(`No live local D1 runtime for ${tag}`);
      const database = await mf.getD1Database('MYCO_DB');
      const statements = unstable_splitSqlQuery(message.sql);
      const params = Array.isArray(message.params) ? message.params : [];
      if (params.length > 0 && statements.length !== 1) throw new Error('bound SQL must be one statement');
      const results = await database.batch(statements.map(sql => {
        const prepared = database.prepare(sql);
        return params.length > 0 ? prepared.bind(...params) : prepared;
      }));
      process.send({ id, results });
    } else if (op === 'object') {
      const mf = workers.get(tag)?.raw.runtimes.find(runtime => runtime.mf !== undefined)?.mf;
      if (!mf) throw new Error(`No live object store for ${tag}`);
      const bucket = await mf.getR2Bucket('BUCKET');
      if (message.text !== undefined) await bucket.put(message.key, message.text);
      process.send({ id, text: await (await bucket.get(message.key))?.text() ?? null });
    } else if (op === 'stop') {
      await workers.get(tag)?.dispose();
      workers.delete(tag);
      observations.delete(tag);
      process.send({ id });
    } else if (op === 'close') {
      await Promise.all([...workers.values()].map(worker => worker.dispose()));
      workers.clear();
      observations.clear();
      process.send({ id });
      process.disconnect();
    } else throw new Error(`Unknown parity dev operation: ${op}`);
  } catch (error) {
    console.error(inspect(error, { depth: 8 }));
    process.send({ id, error: error instanceof Error ? error.stack : inspect(error, { depth: 8 }) });
  }
}

// Lifecycle operations complete in order; paired Deployments share this process and retain separate runtimes.
let pending = Promise.resolve();
process.on('message', message => { pending = pending.then(() => command(message)); });
process.on('disconnect', async () => {
  const deadline = setTimeout(() => {
    if (process.platform === 'win32') process.exit(1);
    else process.kill(-process.pid, 'SIGKILL');
  }, DISCONNECT_DISPOSAL_TIMEOUT_MS);
  try { await Promise.all([...workers.values()].map(worker => worker.dispose())); }
  catch (error) { console.error('Wrangler dev disconnected disposal failed:', inspect(error, { depth: 8 })); process.exitCode = 1; }
  finally { clearTimeout(deadline); process.exit(); }
});
