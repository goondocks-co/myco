import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { IMPORT_HELP, parseArgs } from '@myco/cli/import.js';

describe('the import verb', () => {
  it('reads every flag its help advertises, and refuses the rest without echoing a value', () => {
    expect(parseArgs(['--days', '90', '--max', '10', '--agent', 'codex', '--project', 'proj_2', '--dry-run']).options)
      .toEqual({ windowDays: 90, maxPerAgent: 10, agent: 'codex', project: 'proj_2', dryRun: true });

    // Both directions, and one more. A help text free to disagree with its
    // parser drifts one way; a flag the parser accepts and the help never names
    // is undiscoverable; and a flag a REFUSAL tells someone to use, which no
    // parser accepts, is the worst of the three — it reads as advice and fails.
    // `--server` was exactly that until this gate existed.
    const accepted = (flag: string) => parseArgs([flag]).error !== `unknown option ${flag}`;
    const helpFlags = new Set([...IMPORT_HELP.matchAll(/--[a-z-]+/g)].map((m) => m[0]));
    for (const flag of helpFlags) expect({ flag, accepted: accepted(flag) }).toEqual({ flag, accepted: true });

    // Every flag the parser has a case for is named in the help.
    const parserSource = readFileSync(new URL('../../packages/myco/src/cli/import.ts', import.meta.url), 'utf8');
    const body = parserSource.slice(parserSource.indexOf('export function parseArgs'));
    for (const flag of new Set([...body.matchAll(/case '(--[a-z-]+)'/g)].map((m) => m[1]))) {
      expect({ flag, inHelp: helpFlags.has(flag) }).toEqual({ flag, inHelp: true });
    }

    // Every flag any refusal names is a flag that works. Read from both the
    // verb and the pass it drives, since either may tell someone what to type.
    const importSource = readFileSync(new URL('../../packages/myco/src/member/import.ts', import.meta.url), 'utf8');
    const legacySource = readFileSync(new URL('../../packages/myco/src/member/legacy-import.ts', import.meta.url), 'utf8');
    for (const source of [parserSource, importSource, legacySource]) {
      for (const literal of source.matchAll(/`[^`]*`|'[^']*'/g)) {
        for (const flag of literal[0].matchAll(/--[a-z-]+/g)) {
          expect({ flag: flag[0], accepted: accepted(flag[0]) }).toEqual({ flag: flag[0], accepted: true });
        }
      }
    }

    expect(parseArgs(['--legacy', '/home/u/.myco', '--legacy', '/v/myco.db', '--map', '/r/myco-*=/r/myco'])).toEqual({
      options: { mappings: [{ from: '/r/myco-*', to: '/r/myco' }] }, legacy: ['/home/u/.myco', '/v/myco.db'],
    });
    expect(parseArgs(['--map', 'relative=/r']).error).toBe('--map needs <dir>=<root>, both absolute');
    expect(parseArgs(['--legacy']).error).toBe('--legacy needs a path');
    expect(parseArgs(['--days', 'soon']).error).toBe('--days needs a whole number of at least 1');
    expect(parseArgs(['--days', '0']).error).toBe('--days needs a whole number of at least 1');
    // The value is never echoed: a mistyped flag must not print what followed it.
    const refusal = parseArgs(['--nope', 'super-secret-value']).error ?? '';
    expect(refusal.includes('super-secret-value')).toBe(false);
  });
});
