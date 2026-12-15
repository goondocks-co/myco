/** Server timestamps are epoch milliseconds; a value that small enough to be seconds is treated as seconds. */
function toMillis(ts: number): number {
  return ts < 1e12 ? ts * 1000 : ts;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A schedule's wait as whole minutes, hours or days: the one rounding every page words a wait by, so one instant never reads as two waits. */
export function untilUnits(delta: number): [n: number, unit: 'minute' | 'hour' | 'day'] {
  if (delta < HOUR) return [Math.max(1, Math.floor(delta / MINUTE)), 'minute'];
  return delta < 2 * DAY ? [Math.round(delta / HOUR), 'hour'] : [Math.round(delta / DAY), 'day'];
}

/**
 * How long until a future instant, as the span that follows "in": seconds until two minutes out (a lease renews on a
 * 30s heartbeat), then minutes, hours and days. `coarse` suits a schedule: no seconds, and hours from one hour out.
 * An instant already past is "now"; a caller says what past means.
 */
export function formatUntil(ts: number, now: number = Date.now(), coarse = false): string {
  const delta = toMillis(ts) - now;
  if (delta <= 0) return 'now';
  if (!coarse && delta < 2 * MINUTE) return `${Math.ceil(delta / 1000)}s`;
  if (!coarse && delta < 2 * HOUR) return `${Math.max(1, Math.floor(delta / MINUTE))}m`;
  const [n, unit] = untilUnits(delta);
  return `${n}${unit[0]}`;
}

export function formatDateTime(ts: number | null, options?: Intl.DateTimeFormatOptions): string {
  if (ts === null) return '—';
  return new Date(toMillis(ts)).toLocaleString(undefined, options);
}

/** A count as the viewer's locale writes it, with its thousands separator: the one number formatter on every page. */
export function formatNumber(n: number): string {
  return n.toLocaleString();
}

export function formatCount(n: number, singular: string, plural = `${singular}s`): string {
  return `${formatNumber(n)} ${n === 1 ? singular : plural}`;
}

/** A duration already measured in milliseconds, as a tool call reports one. */
export function formatMillis(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
}

/** A span already measured in milliseconds, from milliseconds up to days: what a person waited. */
export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ${Math.floor((ms % 60_000) / 1000)}s`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3_600_000)}h ${Math.floor((ms % 3_600_000) / 60_000)}m`;
  return `${Math.floor(ms / 86_400_000)}d ${Math.floor((ms % 86_400_000) / 3_600_000)}h`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** A database's size or limit in units of a thousand, as hosting plans state them: "500 MB", "1.2 GB". */
export function formatStorageBytes(bytes: number): string {
  if (bytes < 1000) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 999.5 && unit < units.length - 1) { value /= 1000; unit += 1; }
  return `${value >= 100 ? Math.round(value) : Number(value.toFixed(1))} ${units[unit]}`;
}

/** A price in US dollars, with at least two decimals and every further one it was published with: $0.10, $0.293. */
export function formatUsd(amount: number): string {
  const published = (String(amount).split('.')[1] ?? '').length;
  return `$${amount.toFixed(Math.max(2, published))}`;
}
