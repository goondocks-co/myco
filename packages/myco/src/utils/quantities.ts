const DECIMAL_UNITS = [['GB', 1e9], ['MB', 1e6], ['KB', 1e3]] as const;

/** A byte count in decimal units, the way providers state their limits: `4.9 GB`, `512 KB`, `12 bytes`. */
export function decimalBytes(bytes: number): string {
  for (const [unit, size] of DECIMAL_UNITS) {
    if (bytes >= size) return `${Number((bytes / size).toFixed(bytes >= 10 * size ? 0 : 1))} ${unit}`;
  }
  return `${bytes} byte${bytes === 1 ? '' : 's'}`;
}

/** A duration estimate rounded for a person: `about 40 minutes`, `about 93 hours`. */
export function approximateDuration(ms: number): string {
  const minutes = ms / 60_000;
  if (minutes < 1) return 'under a minute';
  if (minutes < 90) return `about ${Math.round(minutes)} minute${Math.round(minutes) === 1 ? '' : 's'}`;
  return `about ${Math.round(minutes / 60)} hours`;
}
