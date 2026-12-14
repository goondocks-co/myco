import { describe, expect, it } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { filesUnder, moduleKey, REPO_ROOT as ROOT } from '../helpers/import-closure.ts';

const DOCKERFILE = 'packages/myco-server/Dockerfile';

describe('dashboard build inputs', () => {
  it('keeps server source out of the dashboard build', () => {
    expect(readFileSync(join(ROOT, DOCKERFILE), 'utf8')).not.toMatch(/^COPY packages\/myco-server\/src\//m);
  });

  it('builds every subpath the shared package exports, so a consumer resolving through the map finds one', () => {
    // The build's entry points are the exports map itself. A subpath exported
    // without an output resolves from source everywhere the tests look and
    // fails only where a consumer resolves through the map.
    const pkg = JSON.parse(readFileSync(join(ROOT, 'packages/myco-shared/package.json'), 'utf8')) as { exports: Record<string, { import?: string }> };
    const build = readFileSync(join(ROOT, 'packages/myco-shared/scripts/build.mjs'), 'utf8');
    expect(build).toContain('pkg.exports');
    for (const entry of Object.values(pkg.exports)) {
      if (typeof entry.import !== 'string') continue;
      const source = entry.import.replace(/^\.\/dist\//, 'packages/myco-shared/src/').replace(/\.js$/, '.ts');
      expect({ source, exists: existsSync(join(ROOT, source)) }).toEqual({ source, exists: true });
    }
  });

  it('gives the words a queued run is held by exactly one definition', () => {
    const defined: string[] = [];
    const search = ['packages/myco-server/src', 'packages/myco-server/ui/src', 'packages/myco/src', 'packages/myco-shared/src'];
    for (const dir of search) {
      for (const file of filesUnder(join(ROOT, dir))) {
        if (/const HELD_BY_WORDS\s*[:=]/.test(readFileSync(file, 'utf8'))) defined.push(moduleKey(file));
      }
    }
    expect(defined).toEqual(['packages/myco-shared/src/run-holds.ts']);
  });
});
