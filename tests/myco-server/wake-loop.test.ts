/**
 * The self-hosted wake loop: one timer, re-armed from the tick's answer,
 * bounded by a floor, brought forward by `ensure`, and quiet after `stop`.
 */
import { describe, expect, it } from 'bun:test';
import { startWakeLoop } from '@myco-server-worker/platform/bun/wake-loop.js';

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('the wake loop', () => {
  it('keeps a request for work across a tick that was held without doing it', async () => {
    const requests: boolean[] = [];
    const loop = startWakeLoop(async requested => ({ nextWakeMs: 5, held: requests.push(requested) === 1 }), { floorMs: 10_000, soonMs: 5, immediate: false });
    await loop.ensure().then(() => settle(60));
    expect(requests.slice(0, 3)).toEqual([true, true, false]);
    loop.stop();
  });

  it('stop resolves only once a tick already running has returned, and starts no other', async () => {
    let ticks = 0;
    let release: () => void = () => {};
    let returned = false;
    const loop = startWakeLoop(async () => {
      ticks += 1;
      await new Promise<void>((resolve) => { release = resolve; });
      returned = true;
      return { nextWakeMs: 0 };
    }, { floorMs: 5 });
    await settle(5);
    expect(ticks).toBe(1);
    let stopped = false;
    const stopping = loop.stop().then(() => { stopped = true; });
    await settle(10);
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect({ returned, stopped }).toEqual({ returned: true, stopped: true });
    await settle(20);
    expect(ticks).toBe(1);
  });
});
