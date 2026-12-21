/**
 * Which paths the server owns and which the dashboard serves, on both targets.
 *
 * Cloudflare decides it at the edge from `run_worker_first` in `wrangler.toml`; self-hosted decides it in
 * `platform/bun/static.ts` from `isOwnedPath`. Both read the same patterns (`ownedPathPatterns()`, held equal to the
 * toml by `gates.test.ts`), and this holds that they read them the same way: the edge's own router, run here in
 * Miniflare against the committed `[assets]` table, and the self-hosted wrapper agree on every probe. `/x/*` owns the
 * paths under `/x/` and never `/x`, so a dashboard page may sit at `/sessions` while the server keeps `/sessions/…`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { RETIRED_ROUTES, ROUTES, isOwnedPath, ownedPathPatterns } from '@myco-server-worker/routes.js';
import { withStaticAssets, withStaticMap } from '@myco-server-worker/platform/bun/static.js';
import { BUNDLED_WORKER } from '@myco/worker-bundle.generated.js';
import { bootSelfhosted } from '../parity/targets/selfhosted.js';
import type { ParityTarget } from '../parity/harness.js';

const WRANGLER = readFileSync(join(import.meta.dir, '..', '..', 'packages', 'myco-server', 'wrangler.toml'), 'utf8');
const tomlValue = (key: string): string => {
  const line = new RegExp(`^${key} = (.+)$`, 'm').exec(WRANGLER)?.[1];
  expect({ key, found: line !== undefined }).toEqual({ key, found: true });
  return line!;
};
const RUN_WORKER_FIRST = [...tomlValue('run_worker_first').matchAll(/"([^"]+)"/g)].map((m) => m[1]!);
const SHELL = '<!doctype html><div id="root"></div>';
const SERVER = 'server';
const DISCOVERY_PATHS = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/.well-known/openid-configuration', '/.well-known/unknown', '/register'];

/** The dashboard's pages in the plan's URL scheme, each at its bare path. */
const PAGES = ['/', '/sessions', '/knowledge', '/knowledge/plans', '/work', '/projects', '/people', '/settings', '/status', '/me/machines', '/join', '/link', '/device', '/spores', '/plans', '/p/proj_1/sessions'];
/** Every route path, live and retired, with its parameters filled in. */
const ROUTE_PATHS = [...ROUTES, ...RETIRED_ROUTES].map((r) => r.path.replace(/\{[^}]+\}/g, 'x'));
/** The bare path of every `/x/*` pattern that no route serves exactly: what the pattern must not own. */
const BARE_PREFIXES = ownedPathPatterns().filter((p) => p.endsWith('/*')).map((p) => p.slice(0, -2)).filter((p) => !ownedPathPatterns().includes(p));
/** Every exact pattern, which owns its path and nothing under it. */
const EXACT = ownedPathPatterns().filter((p) => !p.endsWith('/*'));
const PROBES = [...new Set([...PAGES, ...ROUTE_PATHS, ...BARE_PREFIXES, ...[...BARE_PREFIXES, ...EXACT].map((p) => `${p}/`)])].sort();

let dir = '';
let mf: Miniflare | null = null;
let protocolMf: Miniflare | null = null;
let native: ParityTarget | null = null;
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
  protocolMf = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: Buffer.from(BUNDLED_WORKER, 'base64').toString('utf8'),
    compatibilityDate: JSON.parse(tomlValue('compatibility_date')) as string,
    assets: {
      directory: dir,
      binding: 'ASSETS',
      routerConfig: { has_user_worker: true },
      run_worker_first: RUN_WORKER_FIRST,
      assetConfig: { not_found_handling: JSON.parse(tomlValue('not_found_handling')) as 'single-page-application' },
    },
  }));
  await protocolMf.ready;
  native = await bootSelfhosted({ uiAssets: { 'index.html': new TextEncoder().encode(SHELL) } });
}, 60_000);
afterAll(async () => {
  await native?.stop();
  await protocolMf?.dispose();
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
  for (const target of ['cloudflare', 'selfhosted'] as const) {
    const request = (path: string, method = 'GET') => target === 'cloudflare'
      ? protocolMf!.dispatchFetch(`http://localhost${path}`, { method })
      : fetch(`${native!.url}${path}`, { method });

    for (const path of DISCOVERY_PATHS) {
      it(`[${target}] answers ${path} with JSON 404 on every method`, async () => {
        for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
          const response = await request(path, method);
          expect({ path, method, status: response.status, type: response.headers.get('content-type')?.split(';')[0] })
            .toEqual({ path, method, status: 404, type: 'application/json' });
          const body = await response.text();
          expect(body).not.toContain('<');
          if (method === 'HEAD') expect(body).toBe('');
          else expect(JSON.parse(body)).toEqual({ error: 'not_found' });
        }
      });
    }

    it(`[${target}] serves the dashboard shell at / and /sessions`, async () => {
      for (const path of ['/', '/sessions']) {
        const response = await request(path);
        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toContain('text/html');
        expect(await response.text()).toBe(SHELL);
      }
    });
  }

  for (const target of ['cloudflare', 'selfhosted'] as const) {
    it(`[${target}] answers a page request no route serves with the shell, and an API client with the server's refusal`, async () => {
      const request = (path: string, accept: string) => target === 'cloudflare'
        ? protocolMf!.dispatchFetch(`http://localhost${path}`, { headers: { accept } })
        : fetch(`${native!.url}${path}`, { headers: { accept } });
      const page = await request('/sessions/ses_1?tab=lineage', 'text/html,application/xhtml+xml');
      expect({ status: page.status, body: await page.text() }).toEqual({ status: 200, body: SHELL });
      const api = await request('/sessions/ses_1', 'application/json');
      expect({ type: api.headers.get('content-type')?.split(';')[0], shell: (await api.text()) === SHELL }).toEqual({ type: 'application/json', shell: false });
      const route = await request('/health', 'text/html');
      expect(await route.json()).toMatchObject({ ok: true });
    });
  }

  it('serves the Sessions page at /sessions on both targets, while the server keeps /sessions/register', async () => {
    expect(await edge('/sessions')).toBe('dashboard');
    expect(await selfhosted('/sessions')).toBe('dashboard');
    expect(await edge('/sessions/register')).toBe('server');
    expect(await selfhosted('/sessions/register', 'POST')).toBe('server');
  });

  it('agrees with the edge on every page, every route, and the bare path of every prefix the server owns', async () => {
    const differ: string[] = [];
    for (const path of PROBES) {
      const [cloudflare, bun] = [await edge(path), await selfhosted(path)];
      if (cloudflare !== bun) differ.push(`${path}: edge ${cloudflare}, self-hosted ${bun}`);
      expect({ path, owned: isOwnedPath(path) }).toEqual({ path, owned: bun === 'server' });
    }
    expect(differ).toEqual([]);
  });

  it('owns every route it serves, and of the dashboard\'s pages only /health, which is the server\'s own', async () => {
    for (const path of ROUTE_PATHS) expect({ path, owner: await selfhosted(path) }).toEqual({ path, owner: 'server' });
    for (const prefix of BARE_PREFIXES) expect({ prefix, owner: await selfhosted(prefix) }).toEqual({ prefix, owner: 'dashboard' });
    const owned: string[] = [];
    for (const page of [...PAGES, '/health']) if (await selfhosted(page) === 'server') owned.push(page);
    expect(owned).toEqual(['/health']);
  });
});
