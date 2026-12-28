/**
 * The self-hosted deployment as a compiled binary runs it.
 *
 * A binary carries its native artifacts and its dashboard, and it locates
 * neither on the host. Three things follow, and each is asserted here:
 *
 *   - the `vec0` extension loads from a path the deployment hands it, rather
 *     than one resolved through an installed package tree the binary has none
 *     of;
 *   - an explicit SQLite library wins over the host lookup, so a deployment
 *     carrying one serves on a machine that has none installed;
 *   - the dashboard is served from bytes the deployment holds, under the same
 *     rules the mounted-directory path serves under.
 *
 * `tests/myco-server/contract/server-bin.test.ts` holds the environment-driven
 * start unchanged; the two together are what "one core, two option sources"
 * means for this target.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from "../../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBunHandler } from '@myco-server-worker/entry/bun.js';
import { bootstrapDatabase } from '@myco-server-worker/platform/bun/server-main.js';
import { FRAME_HEADERS } from '@myco-server-worker/platform/bun/static.js';
import { hostReleaseTarget } from '../../../packages/myco/scripts/release-targets.mjs';
import { builtSqlite } from '../../../scripts/built-sqlite.ts';

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

const scratch = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'myco-binary-'));
  roots.push(root);
  return root;
};

const require_ = createRequire(import.meta.url);

/** The `vec0` artifact for this platform, as a path a deployment would carry. */
function vec0Path(): string {
  const target = hostReleaseTarget()!.name;
  const suffix = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  const manifest = require_.resolve(`sqlite-vec-${target}/package.json`);
  return join(manifest, '..', `vec0.${suffix}`);
}

/** A migrated volume carrying one project and one member, plus the paths a deployment serves it from. */
function volume(): { databasePath: string; blobDir: string } {
  const root = scratch();
  const databasePath = join(root, 'myco.sqlite');
  bootstrapDatabase(databasePath);
  const sqlite = new Database(databasePath);
  sqlite.query(`INSERT INTO projects (project_id,name,created_at) VALUES ('proj_1','a',0)`).run();
  sqlite.query(`INSERT INTO members (id,label,created_at,revoked_at) VALUES ('mem_machine_1','machine_1',0,NULL)`).run();
  sqlite.close();
  return { databasePath, blobDir: join(root, 'blobs') };
}

/** A dashboard build held as bytes, in the shape the generated module carries. */
const shell = (): Record<string, Uint8Array> => ({
  'index.html': new TextEncoder().encode('<!doctype html><title>Myco</title>'),
  'assets/app-abc123.js': new TextEncoder().encode('export const app = 1;'),
});

/** The deployment over a volume, with its dashboard carried as bytes. */
const serving = (paths: ReturnType<typeof volume>) => createBunHandler({
  ...paths, header: 'x-forwarded-for', uiAssets: shell(), native: { library: null, vec0: vec0Path() }, wakeLoop: false,
});

describe('the deployment a compiled binary runs', () => {
  it('serves through the SQLite library it carries, and loads the vector extension into it', () => {
    const carried = builtSqlite(fileURLToPath(new URL('../../../', import.meta.url)), hostReleaseTarget()!.name);
    // CI stages the library before the suite runs, so one missing there is a broken pipeline, not a checkout without build output.
    if (carried?.library == null) {
      expect({ ci: process.env.CI ?? '', staged: false }).toEqual({ ci: '', staged: false });
      return;
    }
    const { databasePath, blobDir } = volume();
    const program = fileURLToPath(new URL('../helpers/carried-library-program.ts', import.meta.url));
    const ran = spawnSync(process.execPath, [program, databasePath, blobDir, carried.library, vec0Path()], { encoding: 'utf8', timeout: 60_000 });
    expect(ran.stderr).not.toContain('rror');
    const served = JSON.parse(ran.stdout) as { health: number; source: string; distance: number };
    expect({ health: served.health, distance: served.distance }).toEqual({ health: 200, distance: 1 });
    // Bun takes another SQLite on macOS only; on Linux and Windows its own is linked in, and loads extensions already.
    if (process.platform !== 'darwin') return;
    expect(served.source).toBe(/^#define SQLITE_SOURCE_ID +"([^"]+)"/m.exec(readFileSync(join(carried.source, 'sqlite3.h'), 'utf8'))![1]!);
  });

  it('answers a deep route with the carried shell, refuses a traversal, and refuses a write to a path it does not own', async () => {
    const handler = await serving(volume());
    try {
      const deep = await handler.fetch(new Request('https://s/p/proj_1/sessions'));
      expect({ status: deep.status, type: deep.headers.get('content-type') })
        .toEqual({ status: 200, type: 'text/html; charset=utf-8' });
      // A shell that can be framed is a shell an attacker can wrap around a
      // page that binds an account to a member.
      expect(deep.headers.get('x-frame-options')).toBe(FRAME_HEADERS['x-frame-options']);

      const hashed = await handler.fetch(new Request('https://s/assets/app-abc123.js'));
      expect({ status: hashed.status, cache: hashed.headers.get('cache-control') })
        .toEqual({ status: 200, cache: 'public, max-age=31536000, immutable' });

      // Resolved against the build root, so a climb out of it lands back inside
      // and answers the shell rather than a file of the host's.
      const escape = await handler.fetch(new Request('https://s/../../etc/passwd'));
      expect(escape.status).toBe(200);
      expect(await escape.text()).toContain('<title>Myco</title>');

      const written = await handler.fetch(new Request('https://s/anywhere', { method: 'PUT' }));
      expect({ status: written.status, allow: written.headers.get('allow') })
        .toEqual({ status: 405, allow: 'GET, HEAD' });
    } finally {
      await handler.close();
    }
  });
});
