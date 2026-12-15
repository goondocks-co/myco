import { describe, expect, it } from 'bun:test';
import path from 'node:path';
import { exports as entries } from '../../../packages/myco-server/package.json';

/** Module resolution itself holds the operator to the entries the server package lists. */
const REPO_ROOT = path.resolve(import.meta.dirname, '../../..');
const OPERATOR = path.join(REPO_ROOT, 'packages/myco/src/server');
const fromOperator = (specifier: string): string => path.relative(REPO_ROOT, Bun.resolveSync(specifier, OPERATOR)).replaceAll('\\', '/');

describe('what the member package can import from the server', () => {
  it('resolves every listed entry to the server source', () => {
    for (const [entry, source] of Object.entries(entries)) {
      expect(fromOperator(`@goondocks/myco-server${entry.slice(1)}`)).toBe(path.posix.join('packages/myco-server', source));
    }
  });

  it.each([
    '@goondocks/myco-server',
    '@goondocks/myco-server/db/schema.js',
    '@goondocks/myco-server/src/db/schema.ts',
    '@myco-server-worker/db/schema.js',
  ])('refuses %s', specifier => {
    expect(() => fromOperator(specifier)).toThrow(/Cannot find (module|package)/);
  });
});
