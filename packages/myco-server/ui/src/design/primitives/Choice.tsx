import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';
import { focusRing } from '../lib/classes';

export interface ChoiceProps {
  /** Shared by every choice of the group. */
  name: string;
  value: string;
  title: string;
  /** What picking it means, or why it can't be picked. */
  detail: string;
  picked: boolean;
  disabled?: boolean;
  onPick: () => void;
  /** What the choice needs once it is picked, such as a field. */
  children?: ReactNode;
}

/** One choice of several, as a card with its reason under it; it shows what it needs once it is picked. */
export function Choice({ name, value, title, detail, picked, disabled = false, onPick, children }: ChoiceProps) {
  return (
    <div className={cn('rounded-control border', picked ? 'border-primary bg-primary-bg' : 'border-line-strong', disabled && 'opacity-70')} data-option={value}>
      <label className={cn('flex min-h-tap items-start gap-s3 px-s4 py-s3', disabled ? 'cursor-not-allowed' : 'cursor-pointer')}>
        <input type="radio" name={name} value={value} checked={picked} disabled={disabled} onChange={onPick} className={cn('mt-[3px] size-s4 shrink-0 accent-[var(--primary)]', focusRing)} />
        <span className="flex min-w-0 flex-col gap-s1">
          <span className="t-body font-medium text-ink">{title}</span>
          <span className="t-small text-muted">{detail}</span>
        </span>
      </label>
      {picked && children != null && <div className="flex flex-col gap-s2 px-s4 pb-s4 sm:pl-[44px]">{children}</div>}
    </div>
  );
}

/** The choices of one question, named for assistive technology by the question. */
export function ChoiceGroup({ legend, children }: { legend: string; children: ReactNode }) {
  return <fieldset className="m-0 flex min-w-0 flex-col gap-s2 border-0 p-0"><legend className="sr-only">{legend}</legend>{children}</fieldset>;
}
