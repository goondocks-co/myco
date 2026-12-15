/**
 * The test program's exclusions match these lists, and every listed path
 * exists. Trees typed by the UI packages' own configs stay excluded here.
 *
 * The Cloudflare declarations must preserve Node's global Buffer type. The
 * package's experimental entrypoint omits the conflicting global declaration.
 */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const TESTS = path.join(REPO, 'tests');
const CONFIG = path.join(REPO, 'tsconfig.tests.json');

/**
 * Trees and files the UI packages' own configs typecheck: they are built
 * against the React and jsdom types under each package's own `ui` directory,
 * which this program does not load. The `check:ui` script covers them.
 */
const TYPED_BY_THE_UI_CONFIGS = [
  'myco-server-ui',
  path.join('setup', 'jsdom.ts'),
  path.join('setup', 'vitest.ts'),
] as const;

interface TestsConfig {
  compilerOptions: { types: string[] };
  include: string[];
  files?: string[];
  exclude: string[];
}

const config = JSON.parse(fs.readFileSync(CONFIG, 'utf-8')) as TestsConfig;

/** A config entry as a `tests/`-relative name, or null when it names something else. */
const underTests = (entry: string): string | null =>
  entry.startsWith('tests/') && entry.length > 'tests/'.length ? entry.slice('tests/'.length) : null;

const excluded = config.exclude.map(underTests).filter((e): e is string => e !== null);

describe('tests/ typecheck coverage', () => {
  test('the config includes the whole tree, so a new test tree is typechecked without an edit', () => {
    expect(config.include).toContain('tests/**/*.ts');
  });

  test('the config includes repository scripts, so typed scripts stay in the same program', () => {
    expect(config.include).toContain('scripts/**/*.ts');
  });

  test('the config excludes exactly what is named here, and nothing is named twice', () => {
    expect([...excluded].sort()).toEqual([...TYPED_BY_THE_UI_CONFIGS].sort());
    expect(new Set(TYPED_BY_THE_UI_CONFIGS).size).toBe(TYPED_BY_THE_UI_CONFIGS.length);
  });

  test('the config has no survivor files list; every included test is typechecked by include', () => {
    expect(config.files ?? []).toEqual([]);
  });

  test('every name still resolves on disk, so a deletion cannot leave a stale one behind', () => {
    expect(TYPED_BY_THE_UI_CONFIGS.filter((name) => !fs.existsSync(path.join(TESTS, name)))).toEqual([]);
  });

  test('the Cloudflare declarations the program loads declare no global Buffer', () => {
    const entry = config.compilerOptions.types.find((name) => name.startsWith('@cloudflare/workers-types'));
    expect(entry).toBe('@cloudflare/workers-types/experimental');
    const declarations = fs.readFileSync(path.join(REPO, 'node_modules', entry!, 'index.d.ts'), 'utf-8');
    expect(declarations.split('\n').filter((line) => /^declare (const|var|let) Buffer\b/.test(line))).toEqual([]);
  });
});
