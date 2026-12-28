/**
 * Cross-package pin: the server derives the same ids the member derives.
 *
 * A plan a member captures from a file and a plan the Deployment records for
 * the same file through the tool surface must share one row, so the two
 * derivations are held byte-equal here against fixed inputs.
 */
import { describe, expect, it } from 'bun:test';
import { deriveId, planKeyForPath } from '@myco/member/envelope.js';
import { uuidv5 } from '@myco-server-worker/hash.js';

describe('derived id parity', () => {
  it('derives the member plan key for a file, and the same id for any parts', async () => {
    const cases: string[][] = [
      ['plan', 'proj_1', 'docs/plans/x.md'],
      ['plan', 'proj_ecfd2c27e50729848003a856c1c3747e', 'docs/superpowers/plans/2026-08-29-921a.md'],
      ['plan-key', 'proj_1', 'primary'],
      ['subagent', 'sess_1', 'agent-a'],
      ['plan', 'p', 'ünïcode/päth.md'],
    ];
    for (const parts of cases) {
      expect({ parts, id: await uuidv5(...parts) }).toEqual({ parts, id: deriveId(...parts) });
    }
    expect(await uuidv5('plan', 'proj_1', 'docs/plans/x.md')).toBe(planKeyForPath('proj_1', 'docs/plans/x.md'));
  });
});
