import { afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLocalDeployment, ensureLocalSecrets, DEFAULT_LOCAL_RECORD, peekLocalPaths, readLocalSecrets, writeLocalRecord, writeLocalSecrets } from '@myco/server/local.js';
import { type LocalPreparePlan, type LocalPrepareDeps } from '@myco/server/local-lifecycle.js';
import { LocalVolume, volumeIdentity } from '@myco/server/local-volume.js';
import { defaultSpec } from '@myco/server/service.js';
import { nativeServicePlatform } from '../../helpers/native-service-platform.js';
import { schemaSqlite } from '../../myco-server/helpers/schema-image.js';

export const native = { library: null, vec0: null };
export const homes: string[] = [];
export const disposers: (() => void)[] = [];
export function installLocalLifecycle(): void {
  afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true }); });
}

export function writeSchemaImage(databasePath: string, options: { through?: number } = {}): void {
  using sqlite = schemaSqlite(options);
  fs.writeFileSync(databasePath, sqlite.serialize());
}

export function fixture(create = true, name = 'myco', options: { through?: number } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-native-lifecycle-'));
  homes.push(root);
  const home = path.join(root, name);
  const paths = peekLocalPaths(home);
  if (create) {
    ensureLocalSecrets(paths);
    writeSchemaImage(paths.databasePath, options);
    // Native bootstrap completes budget activation on current volumes. Historical fixtures must stay at their requested step.
    if (options.through === undefined) createLocalDeployment(DEFAULT_LOCAL_RECORD, native, paths);
    else writeLocalRecord(DEFAULT_LOCAL_RECORD, paths);
  }
  const spec = defaultSpec(path.join(root, 'bin', 'myco'), root, 'darwin', home);
  const platform = nativeServicePlatform(paths, spec);
  disposers.push(platform.dispose);
  const deps: LocalPrepareDeps = { native, userHome: root, binaryPath: path.join(root, 'bin', 'myco'),
    service: { platform: 'darwin', runner: platform.runner },
    fetchImpl: Object.assign(async () => new Response('ok'), { preconnect: () => {} }),
    confirmStop: async () => true };
  return { root, home, paths, deps, platform, spec };
}
export const plan: LocalPreparePlan = { retryCommand: 'myco server install --target local', port: DEFAULT_LOCAL_RECORD.port, signIn: 'skip', owner: 'mint', serve: 'service' };
export function signIn(f: ReturnType<typeof fixture>) {
  writeLocalSecrets({ ...readLocalSecrets(f.paths), GITHUB_CLIENT_ID: 'test-app', GITHUB_CLIENT_SECRET: 'test-secret' }, f.paths);
}
export function serve(f: ReturnType<typeof fixture>) {
  return new LocalVolume(f.paths).serve({ pending: () => false, startup: () => {},
    identity: () => volumeIdentity(f.paths.databasePath, () => null), start: async () => ({ stop: async () => {} }) });
}
export function tree(root: string): unknown {
  if (!fs.existsSync(root)) return null;
  return fs.readdirSync(root).sort().map(name => {
    const file = path.join(root, name);
    return fs.statSync(file).isDirectory() ? [name, tree(file)] : [name, fs.readFileSync(file).toString('base64')];
  });
}
