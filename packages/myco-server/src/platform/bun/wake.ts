/**
 * The self-hosted process's clock: the wake loop, bound to the tick.
 *
 * The entry point wires this in and out; what a wake does lives in the core.
 */
import type { ServerEnv } from '../../core/adapters.js';
import { runTick, tickPacer } from '../../core/tick.js';
import { FENCED_WAKE_MS, wakeAdmitted } from '../../core/wake-fence.js';
import { startWakeLoop, WAKE_FLOOR_MS, type WakeLoop } from './wake-loop.js';

/** Start the loop for this env and hand it the wake port; `stop` ends it. */
export function startBunWake(env: ServerEnv): WakeLoop {
  // Paced as every target's own clock is: a chained wake inside the cadence only drains (`TickPacer`).
  const pacer = tickPacer();
  // A fenced Deployment's wake starts nothing and looks again later, keeping any request for work, as the hosted clock's does.
  const loop = startWakeLoop(async workRequested => await wakeAdmitted(() => env.db, 'clock')
    ? runTick(env, Date.now(), { wake: 'clock', pacer, workRequested })
    : { nextWakeMs: FENCED_WAKE_MS, held: true }, { floorMs: WAKE_FLOOR_MS });
  env.wake = loop.ensure;
  return loop;
}
