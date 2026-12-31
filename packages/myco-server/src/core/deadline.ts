/**
 * Runs `work` under a signal that aborts after `ms`, and ends the timer with the work. A timer that outlives its work
 * keeps a hosted object running, and billed, until it fires, and holds back that object's next alarm. The work has to
 * honour the signal, and to do inside itself all that the limit covers, such as reading an answer's body.
 */
export async function withDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(`The deadline of ${ms} ms passed`, 'TimeoutError')), ms);
  try { return await work(controller.signal); } finally { clearTimeout(timer); }
}

/** What `work` answers within `ms`, else what `late` answers. The work itself goes on. */
export function answeredWithin<T, L>(work: Promise<T>, ms: number, late: () => L): Promise<T | L> {
  return withDeadline(ms, (signal) => Promise.race([work, new Promise<L>((resolve, reject) => {
    signal.addEventListener('abort', () => { try { resolve(late()); } catch (error) { reject(error); } }, { once: true });
  })]));
}
