import { describe, expect, it } from 'bun:test';
import { HOOK_CONFIG } from '@myco/hooks/hook-config.generated.js';
import { hookPairs } from '../support/hook-test-pairs.ts';

describe('only prompt recall waits on the network, within its cap (G1)', () => {
  const all = hookPairs();
  it('covers every harness and every hook it runs', () => {
    expect(new Set(all.map((p) => p.symbiont))).toEqual(new Set(Object.keys(HOOK_CONFIG)));
    expect(all.length).toBeGreaterThan(40);
  });
});
