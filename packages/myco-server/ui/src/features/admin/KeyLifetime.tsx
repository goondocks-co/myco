import { KEY_DAYS, keyLifetimeDays } from '@goondocks/myco-shared/key-lifetime';
import { Input } from '../../design';

/** What the field starts at. */
export const KEY_DAYS_START = String(KEY_DAYS.default);
/** Whether what was typed is a lifetime the server takes. */
export const keyDaysValid = (days: string): boolean => days.trim() !== '' && keyLifetimeDays(Number(days)) !== null;

/** How many days a new key lasts. */
export function KeyLifetime({ id, days, onChange }: { id: string; days: string; onChange: (days: string) => void }) {
  return (
    <>
      <label className="t-small text-muted" htmlFor={id}>Lifetime in days ({KEY_DAYS.min}–{KEY_DAYS.max})</label>
      <Input id={id} type="number" min={KEY_DAYS.min} max={KEY_DAYS.max} required value={days} onChange={(event) => onChange(event.target.value)} />
    </>
  );
}
