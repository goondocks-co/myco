import { createHash } from 'node:crypto';
import { DEFAULT_BINARY_UPDATE_DEPS } from '@myco/upgrade/apply-binary.js';
import fs from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { SERVER_SCHEMA_VERSION } from '@goondocks/myco-server/contract';
import { migrationFileAfter } from '@goondocks/myco-server/hosted';
import { requestTablesSql } from '@goondocks/myco-shared/server-update';
import { operateServer } from '@myco/upgrade/server-operator.js';
import { assetName, resolveTargetTriple } from '@myco/upgrade/release-assets.js';
import { OperatorMaintenance, OperatorSignedOut, runServerProgram } from '@myco/upgrade/server-program.js';
import { getPluginVersion, setPluginVersion } from '@myco/version.js';
import { systemRunner, type CommandRunner } from '@myco/server/runner.js';
import { VECTOR_METADATA_FIELDS } from '@myco/server/vector-config.js';
import { fakeWranglerRunner } from './wrangler.js';
import { d1Api } from './d1-api.js';

export const account = 'a'.repeat(32);
export const old = '11111111-2222-4333-8444-555555555555';
export const candidate = '22222222-3333-4444-8555-666666666666';
export const release = '2.0.1';
export const origin = 'https://fixture.invalid';

export function published(root: string) {
  const script = `#!/bin/sh
exec "${process.execPath}" "${import.meta.path}" "${root}" "$0" "$@"
`;
  const asset = assetName(resolveTargetTriple());
  const sum = createHash('sha256').update(script).digest('hex') + '  ' + asset;
  return { releases: async () => [release, '2.1.0'].map(version => ({ tag_name: 'myco/v' + version, prerelease: false,
      assets: [asset, 'SHA256SUMS'].map(name => ({ name, browser_download_url: origin + '/' + name })) })),
    binary: { ...DEFAULT_BINARY_UPDATE_DEPS, ready: () => ({ runs: true as const }),
      download: async (url: string, dest: string) => fs.writeFileSync(dest, url.endsWith(asset) ? script : sum) } };
}

export function provider(root: string, home: string, db: Database) {
  const file = (name: string) => path.join(root, name);
  const predecessorFile = file('predecessor-schema');
  const predecessorSchema = fs.existsSync(predecessorFile)
    ? Number(fs.readFileSync(predecessorFile, 'utf8')) : SERVER_SCHEMA_VERSION - 1;
  const probe = '33333333-4444-4555-8666-777777777777';
  const secret = '44444444-5555-4666-8777-888888888888';
  const active = () => fs.existsSync(file('secret')) ? secret : fs.existsSync(file('probe')) ? probe : fs.existsSync(file('switched')) ? candidate : old;
  const version = () => active() === old || active() === secret ? '2.0.0' : active() === probe ? fs.readFileSync(file('probe'), 'utf8') : release;
  const stop = (phase: string) => {
    if (import.meta.main && fs.existsSync(file(phase))) {
      fs.unlinkSync(file(phase));
      process.kill(process.pid, 'SIGKILL');
    }
  };
  const answer = (value: unknown) => ({ code: 0, stdout: typeof value === 'string' ? value : JSON.stringify(value), stderr: '' });
  const guard = () => {
    if (fs.existsSync(file('guard')) &&
      db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key='maintenance_claim'").get()?.value !== fs.readFileSync(file('guard'), 'utf8')) {
      throw new Error('The write hold changed before traffic was confirmed');
    }
  };
  const command: CommandRunner = { async run(_cmd, args, options) {
    guard();
    const [product, action] = args.slice(2);
    if (fs.existsSync(file('denied')) && product === fs.readFileSync(file('denied'), 'utf8')) {
      return { code: 1, stdout: '', stderr: 'permission denied' };
    }
    if (product === 'whoami') return systemRunner().run('wrangler', ['whoami'], {
      ...options, env: { ...options?.env, PATH: root }, cwd: root,
    });
    if (product === 'd1' && action === 'list') return answer([{ name: 'fixture', uuid: old }]);
    if (product === 'd1' && action === 'execute') {
      const sql = args[args.indexOf('--command') + 1]!;
      const batch = sql.startsWith('SELECT CASE WHEN') ? sql.split(';\n') : [sql];
      const rows = db.transaction(() => batch.map(q => ({ success: true, results: db.query(q).all() })))();
      if (import.meta.main && process.argv[3] === 'advance' && db.query("SELECT 1 FROM server_update_requests WHERE state='accepted' AND release='2.1.0'").get()) {
        process.kill(process.pid, 'SIGKILL');
      }
      guard();
      if (import.meta.main && db.query("SELECT 1 FROM schema_meta WHERE key='maintenance_claim' AND json_extract(value,'$.owner')=?").get(process.argv.at(-1)!)) stop('claimed');
      return answer(rows);
    }
    if (product === 'd1' && action === 'time-travel' && db.filename) {
      fs.rmSync(file('bookmark'), { force: true });
      db.query('VACUUM INTO ?').run(file('bookmark'));
    }
    if (product === 'd1' && action === 'time-travel') return answer({ bookmark: '00000085-0000024c-00004c6d-8e61117bf38d7adb71b934ebbf891683' });
    if (product === 'd1' && action === 'migrations') {
      if (fs.existsSync(file('migration'))) return { code: 1, stdout: '', stderr: 'migration SQL refused' };
      stop('migrating');
      if (fs.existsSync(file('higher')) || fs.existsSync(file('guard'))) {
        const before = db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key='version'").get()!;
        const step = migrationFileAfter(Number(before.value))!;
        db.exec(fs.readFileSync(path.join(options!.cwd!, 'migrations', step), 'utf8'));
        guard();
        stop('higher');
        return answer('');
      }
      if (!db.query(requestTablesSql().sql).get()) db.exec(fs.readFileSync(path.join(import.meta.dir, '../../../packages/myco-server/migrations/0909_v909.sql'), 'utf8'));
      db.run("UPDATE schema_meta SET value=? WHERE key='version'", [String(SERVER_SCHEMA_VERSION)]);
      return answer('');
    }
    if (product === 'deployments' && action === 'status') {
      if (fs.existsSync(file('split'))) return answer({ versions: [candidate, probe].map(version_id => ({ version_id, percentage: 50 })) });
      if (active() === probe) fs.rmSync(file('guard'), { force: true });
    }
    if (product === 'deployments') return answer(action === 'list' ? 'Version ID: ' + active() : { versions: [{ version_id: active(), percentage: 100 }] });
    if (product === 'triggers' && fs.existsSync(file('triggers'))) {
      fs.unlinkSync(file('triggers'));
      return { code: 1, stdout: '', stderr: 'trigger changes refused' };
    }
    if (product === 'secrets-store') return answer('List request returned no secrets');
    if (product === 'secret') return answer([{ name: 'SESSION_SECRET' }]);
    if (product === 'rollback') {
      fs.rmSync(file('split'), { force: true });
      if (fs.existsSync(file('probe'))) fs.unlinkSync(file('probe'));
      else if (args[3] === old) fs.rmSync(file('switched'), { force: true });
      else fs.appendFileSync(file('switched'), 'activated');
    }
    if (product === 'versions' && action === 'view' && args[4] === secret) return answer({ id: secret, annotations: { 'workers/triggered_by': 'secret' } });
    if (product === 'versions' && action === 'view') return answer({ id: args[4], annotations: {
      'workers/message': 'Myco Worker ' + JSON.stringify({ release: args[4] === candidate ? release : version(), writeFence: true, schema: args[4] === old && !fs.existsSync(file('same-schema')) ? predecessorSchema : SERVER_SCHEMA_VERSION }),
    } });
    if (product === 'versions' && action === 'upload' && fs.existsSync(file('upload'))) {
      return { code: 1, stdout: '', stderr: 'bundle too large' };
    }
    if (product === 'versions' && action === 'upload') return answer('Worker Version ID: ' + (active() === candidate || getPluginVersion() === '2.1.0' ? probe : candidate));
    if (product === 'versions' && action === 'deploy') {
      if (fs.existsSync(file('broken')) && getPluginVersion() === release) return { code: 1, stdout: '', stderr: 'candidate cannot serve' };
      fs.rmSync(file('secret'), { force: true });
      if (args[4] === probe + '@100%') fs.writeFileSync(file('probe'), getPluginVersion());
      else fs.appendFileSync(file('switched'), 'activated');
      stop('lost');
    }
    if (product === 'vectorize' && action === 'get') return answer({ config: { dimensions: 1536, metric: 'cosine' } });
    if (product === 'vectorize' && action === 'list-metadata-index') return answer(VECTOR_METADATA_FIELDS.map(propertyName =>
      ({ propertyName, indexType: propertyName === 'created_at' ? 'number' : 'string' })));
    if (product === 'vectorize') return answer([]);
    return answer('');
  } };
  return { mycoHome: home, accountId: account, runner: fakeWranglerRunner(command), placement: d1Api(() => db).operator,
    readRetry: { sleep: async () => {} },
    fetchImpl: Object.assign(async () => {
      if (fs.existsSync(file('propagating'))) {
        if (fs.readFileSync(file('propagating'), 'utf8') === 'stale') {
          fs.writeFileSync(file('propagating'), 'offline');
          return Response.json({ ok: true, release: '2.0.0' });
        }
        fs.unlinkSync(file('propagating'));
        throw new TypeError('offline');
      }
      return Response.json({ ok: true, release: version() });
    }, { preconnect() {} }),
    settings: async () => {
      if (db.query("SELECT 1 FROM schema_meta WHERE key='maintenance_claim'").get()) throw new Error('maintenance');
      // The version before still answers now and then, and refuses the newer schema.
      if (fs.existsSync(file('version-before')) && active() === candidate) {
        const how = fs.readFileSync(file('version-before'), 'utf8');
        if (how !== 'stays') fs.unlinkSync(file('version-before'));
        throw new OperatorMaintenance('unavailable', how === 'page' ? undefined : 'unavailable');
      }
      if (fs.existsSync(file('signed-out'))) throw new OperatorSignedOut('unauthorized');
      if (fs.existsSync(file('bad-settings')) && active() === candidate) throw new Error('unauthorized');
      return { serverUpdatePending: true };
    },
  };
}

if (import.meta.main) {
  const root = process.argv[2]!;
  const db = new Database(path.join(root, 'database'));
  db.run('PRAGMA busy_timeout=5000');
  setPluginVersion(path.basename(path.dirname(process.argv[3]!)));
  const options = { ...provider(root, process.env.MYCO_HOME!, db), report: console.log };
  if (process.argv[3] === 'advance') {
    setPluginVersion(release);
    await operateServer({ ...options, ...published(root) }, 'manual');
  } else await runServerProgram(options, process.argv.at(-1)!);
  db.close();
}
