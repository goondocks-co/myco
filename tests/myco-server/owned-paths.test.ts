import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

import { withStaticAssets, withStaticMap } from '@myco-server-worker/platform/bun/static.js';
const WRANGLER = readFileSync(join(import.meta.dir, '..', '..', 'packages', 'myco-server', 'wrangler.toml'), 'utf8');
const tomlValue = (key: string): string => {
  const line = new RegExp(`^${key} = (.+)$`, 'm').exec(WRANGLER)?.[1];
  expect({ key, found: line !== undefined }).toEqual({ key, found: true });
  return line!;
};
const RUN_WORKER_FIRST = [...tomlValue('run_worker_first').matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
const SHELL = '<!doctype html><div id="root"></div>';
const SERVER = 'server';

let dir = '';
let mf: Miniflare | null = null;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'myco-owned-paths-'));
  writeFileSync(join(dir, 'index.html'), SHELL);
  mf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: `export default { fetch: () => new Response(${JSON.stringify(SERVER)}, { status: 401 }) }`,
    compatibilityDate: JSON.parse(tomlValue('compatibility_date')) as string,
    assets: {
      directory: dir,
      routerConfig: { has_user_worker: true },
      run_worker_first: RUN_WORKER_FIRST,
      assetConfig: { not_found_handling: JSON.parse(tomlValue('not_found_handling')) as 'single-page-application' },
    },
  }));
  await mf.ready;
}, 60_000);
afterAll(async () => {
  await mf?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

/** Who answers `path` at the edge: the Worker or the dashboard. */
async function edge(path: string): Promise<'server' | 'dashboard'> {
  const res = await mf!.dispatchFetch(`http://localhost${path}`);
  const body = await res.text();
  if (body === SERVER) return 'server';
  expect({ path, body }).toEqual({ path, body: SHELL });
  return 'dashboard';
}

/** Who answers `path` self-hosted, through both static wrappers, which must agree. */
async function selfhosted(path: string, method = 'GET'): Promise<'server' | 'dashboard'> {
  const next = async () => new Response(SERVER, { status: 401 });
  const answers = await Promise.all([
    withStaticAssets(dir, next)(new Request(`https://s${path}`, { method })),
    withStaticMap({ 'index.html': new TextEncoder().encode(SHELL) }, next)(new Request(`https://s${path}`, { method })),
  ].map(async (pending) => ((await (await pending).text()) === SERVER ? 'server' as const : 'dashboard' as const)));
  expect({ path, agree: answers[0] === answers[1] }).toEqual({ path, agree: true });
  return answers[0]!;
}

describe('the paths the server owns, read the same way on both targets', () => {

  it('serves the Sessions page at /sessions on both targets, while the server keeps /sessions/register', async () => {
    expect(await edge('/sessions')).toBe('dashboard');
    expect(await selfhosted('/sessions')).toBe('dashboard');
    expect(await edge('/sessions/register')).toBe('server');
    expect(await selfhosted('/sessions/register', 'POST')).toBe('server');
  });
});
