import { describe, it, expect } from 'bun:test';
import { createIngestThrottle } from './helpers/throttle.js';

describe('ingest throttle', () => {
  it('recovers after the window', async () => {
    let now = 0;
    const t = createIngestThrottle(1, 1_000, 100, () => now);
    await t.limit({ key: 'k' });
    expect((await t.limit({ key: 'k' })).success).toBe(false);
    now = 1_001;
    expect((await t.limit({ key: 'k' })).success).toBe(true);
  });

  it('keeps a limited key limited while junk keys flood the map', async () => {
    const t = createIngestThrottle(1, 60_000, 10, () => 0);
    await t.limit({ key: 'k' });
    expect((await t.limit({ key: 'k' })).success).toBe(false);
    for (let i = 0; i < 1_000; i++) await t.limit({ key: `junk${i}` });
    expect((await t.limit({ key: 'k' })).success).toBe(false);
  });
});
