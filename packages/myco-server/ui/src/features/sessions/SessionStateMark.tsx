import { StatusChip } from '../../design';
import { quietWords, type SessionState } from '../../lib/session-state';

/**
 * A session's state where a row or a header marks it: the pulsing Live chip, or for an open session gone quiet the
 * fact Myco has, "Last active 14:05 · no end reported". An ended session is not marked.
 */
export function SessionStateMark({ state, now, className }: { state: SessionState; now: number; className?: string }) {
  if (state.kind === 'live') return (
    <StatusChip tone="ok" className={className} data-session-state="live">
      <span aria-hidden className="size-s2 rounded-pill bg-ok motion-safe:animate-pulse" />
      Live
    </StatusChip>
  );
  if (state.kind === 'quiet') return <StatusChip className={className} data-session-state="quiet">{quietWords(state.lastActiveAt, now)}</StatusChip>;
  return null;
}
