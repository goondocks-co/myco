/**
 * The Cloudflare declarations must preserve Node's global Buffer type. The
 * package's experimental entrypoint omits the conflicting global declaration.
 */
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = fileURLToPath(new URL('../../', import.meta.url));
const CONFIG = path.join(REPO, 'tsconfig.tests.json');

interface TestsConfig {
  compilerOptions: { types: string[] };
  include: string[];
}

const config = JSON.parse(fs.readFileSync(CONFIG, 'utf-8')) as TestsConfig;

describe('tests/ typecheck coverage', () => {
  test('the config includes the whole tree, so a new test tree is typechecked without an edit', () => {
    expect(config.include).toContain('tests/**/*.ts');
  });

  test('the config includes repository scripts, so typed scripts stay in the same program', () => {
    expect(config.include).toContain('scripts/**/*.ts');
  });

  test('the Cloudflare declarations the program loads declare no global Buffer', () => {
    const entry = config.compilerOptions.types.find((name) => name.startsWith('@cloudflare/workers-types'));
    expect(entry).toBe('@cloudflare/workers-types/experimental');
    const declarations = fs.readFileSync(path.join(REPO, 'node_modules', entry!, 'index.d.ts'), 'utf-8');
    expect(declarations.split('\n').filter((line) => /^declare (const|var|let) Buffer\b/.test(line))).toEqual([]);
  });
});
