import { type ReactNode } from 'react';
import { dayHeadingWords } from '@goondocks/myco-shared/time-words';
import { cn } from '../../lib/cn';
import { formatNumber } from '../../lib/format';

/** A day in words relative to now, as every day heading names it. */
export const dayLabel = (at: number, now: number = Date.now()): string => dayHeadingWords(at, now);

export interface DayGroupProps {
  /** The day in words; `dayLabel` makes one from a time. */
  label: string;
  /** How many items the day holds, when the count helps. */
  count?: number;
  children: ReactNode;
  className?: string;
}

/** One day of a list: a quiet separator line naming the day, then its rows. */
export function DayGroup({ label, count, children, className }: DayGroupProps) {
  return (
    <section aria-label={label} className={cn('flex flex-col', className)}>
      <h3 className="flex items-baseline gap-s2 border-b border-line bg-surface-2 px-s4 py-s2 t-small font-medium text-muted">
        {label}
        {count != null && <span className="t-meta font-normal">{formatNumber(count)}</span>}
      </h3>
      {children}
    </section>
  );
}
