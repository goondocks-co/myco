import { useEffect, useRef, useState } from 'react';
import { Button } from '../primitives/Button';

/** How long a note stays when nobody points at it. */
const NOTE_MS = 7_000;

export interface NoteBarProps { words: string; onUndo?: () => void; onDone: () => void }

/** A short note at the foot of the screen, with a way to undo what it says. It stays while it is pointed at or holds the focus. */
export function NoteBar({ words, onUndo, onDone }: NoteBarProps) {
  const [held, setHeld] = useState(false);
  const done = useRef(onDone);
  done.current = onDone;
  useEffect(() => {
    if (held) return undefined;
    const timer = setTimeout(() => done.current(), NOTE_MS);
    return () => clearTimeout(timer);
  }, [held]);
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-[80px] z-40 flex justify-center px-s4 sm:bottom-s6">
      <div
        role="status"
        data-list-note=""
        className="pointer-events-auto flex max-w-measure items-center gap-s4 rounded-control border border-line-strong bg-surface-3 px-s4 py-s2 t-body text-ink shadow-[var(--shadow-overlay)]"
        onMouseEnter={() => setHeld(true)} onMouseLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}
      >
        <span>{words}</span>
        {onUndo !== undefined && <Button size="sm" onClick={onUndo}>Undo</Button>}
      </div>
    </div>
  );
}
