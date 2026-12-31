/**
 * Runs `work` under a signal that aborts after `ms`, and ends the timer and the signal with the work. A timer that
 * outlives its work keeps a hosted object running, and billed, until it fires, and holds back that object's next alarm;
 * an answer whose body nobody read keeps its connection open. The work has to honour the signal, and to do inside itself
 * all that needs it, such as reading an answer's body.
 */
export async function withDeadline<T>(ms: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(`The deadline of ${ms} ms passed`, 'TimeoutError')), ms);
  try { return await work(controller.signal); } finally { clearTimeout(timer); controller.abort(); }
}

/** What `work` answers within `ms`, else what `late` answers. The work itself goes on. */
export async function answeredWithin<T, L>(work: Promise<T>, ms: number, late: () => L): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const passed = new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); });
  try { return await Promise.race([work, passed.then(late)]); } finally { clearTimeout(timer); }
}
