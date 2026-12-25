export const KEY_DAY_MS = 86_400_000;
/** A person carries each new key to the program that holds it by hand, so a key lasts a year unless they choose less. */
export const KEY_DAYS = { min: 1, max: 365, default: 365 } as const;
export const KEY_DAYS_ERROR = `expires_in_days must be a whole number of days from ${KEY_DAYS.min} to ${KEY_DAYS.max}`;

export function keyLifetimeDays(days: unknown): number | null {
  if (days === undefined) return KEY_DAYS.default;
  return typeof days === 'number' && Number.isSafeInteger(days) && days >= KEY_DAYS.min && days <= KEY_DAYS.max ? days : null;
}

export const keyExpiry = (now: number, days: number) => now + days * KEY_DAY_MS;
