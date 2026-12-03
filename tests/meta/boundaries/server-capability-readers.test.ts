import { expect, it } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { isPlainTableDeclaration } from '../../helpers/table-declaration-boundary.js';

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? sources(path) : path.endsWith('.ts') ? [path] : [];
  });
}

it('keeps project capability SQL in settings, apart from schema ownership', () => {
  const owners = new Set([
    'packages/myco-server/src/core/settings.ts',
    'packages/myco-server/src/db/schema.ts',
    'packages/myco-server/src/db/schema-v693.ts',
    'packages/myco-server/src/db/schema-v710.ts',
    'packages/myco-server/src/db/settings/leaves.ts',
    'packages/myco-server/src/db/settings/admission.ts',
  ]);
  expect(sources('packages/myco-server/src')
    .filter((path) => {
      if (owners.has(path)) return false;
      const text = readFileSync(path, 'utf8');
      return /\bproject_capabilities\b/.test(text) && !isPlainTableDeclaration(path, text);
    })).toEqual([]);
});
