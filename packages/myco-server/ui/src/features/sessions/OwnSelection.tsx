import { useState } from 'react';
import { Button, type DataTableSelection } from '../../design';
import { useIsAdmin } from '../../hooks/use-me';
import { sessionHeadingText } from '../../lib/session-text';
import { DeleteOwnSessionsDialog, deletedWords } from './DeleteSessions';
import type { SessionListRow } from './wire';
import { count } from './words';

export interface OwnSelection extends DataTableSelection<SessionListRow> {
  chosen: readonly SessionListRow[];
  replace: (rows: readonly SessionListRow[]) => void;
}

/** The sessions a person has picked from their own under one set of filters; `under` names the filters, and another set starts with none picked. */
export function useOwnSelection(under: string, rowKey: (row: SessionListRow) => string): OwnSelection {
  const [held, setHeld] = useState<{ under: string; rows: ReadonlyMap<string, SessionListRow> }>({ under, rows: new Map() });
  const rows: ReadonlyMap<string, SessionListRow> = held.under === under ? held.rows : new Map();
  const replace = (next: readonly SessionListRow[]) => setHeld({ under, rows: new Map(next.map((row) => [rowKey(row), row])) });
  return {
    picked: new Set(rows.keys()),
    chosen: [...rows.values()],
    name: (row) => `Select ${sessionHeadingText(row)}`,
    onToggle: (row) => replace(rows.has(rowKey(row)) ? [...rows.values()].filter((other) => rowKey(other) !== rowKey(row)) : [...rows.values(), row]),
    replace,
  };
}

/** Above a person's own sessions: how many are picked, the action on them, and how the last one went. */
export function OwnSelectionBar({ selection, shown }: { selection: OwnSelection; shown: readonly SessionListRow[] }) {
  const admin = useIsAdmin();
  const [confirming, setConfirming] = useState(false);
  const [said, setSaid] = useState<string | null>(null);
  const { chosen, picked, replace } = selection;
  if (shown.length === 0 && chosen.length === 0 && said === null) return null;
  return (
    <div className="flex flex-wrap items-center gap-s3" data-own-selection="">
      {chosen.length > 0 ? <p className="t-small text-muted">{count(chosen.length, 'session')} selected.</p>
        : shown.length > 0 && <p className="t-small text-muted">Select the sessions you want to delete.</p>}
      {picked.size < shown.length && <Button variant="ghost" size="sm" onClick={() => replace(shown)}>Select all shown</Button>}
      {chosen.length > 0 && <>
        <Button variant="ghost" size="sm" onClick={() => replace([])}>Clear</Button>
        <Button variant="danger" size="sm" onClick={() => { setSaid(null); setConfirming(true); }}>Delete…</Button>
      </>}
      {said !== null && <p role="status" className="w-full t-small text-ink-2">{said}</p>}
      <DeleteOwnSessionsDialog chosen={chosen} admin={admin} open={confirming} onClose={() => setConfirming(false)}
        onDeleted={(answer) => { setConfirming(false); setSaid(deletedWords(answer, admin)); replace([]); }} />
    </div>
  );
}
