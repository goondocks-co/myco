import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { AgentEntry, AgentsList, SaveAgents } from '@goondocks/myco-shared/agents-list';
import { Button, ConfirmDialog } from '../../../design';
import { saveRefusal, saveRefusalWords, useAgentsListNow, useSaveAgents } from '../../../hooks/use-agents';
import { listed } from '../../today/words';
import { entriesOf, runnersOf } from './words';

export type SavedEntries = SaveAgents['entries'];
/** Entries as they stand, named by id, so saving them again keeps or brings back each one with its login. */
export const kept = (entries: readonly AgentEntry[]): NonNullable<SavedEntries> => entries.map(({ id, agent, models, efforts }) => ({ id, agent, models, efforts }));

/** One change of a list: what it becomes, what to say once it has, and the logins billed for use the person said yes to. */
export interface ListChange {
  /** The list the change was made on. */
  list: AgentsList;
  /** The runner whose own list changes; null for the server's. */
  scope: string | null;
  entries: SavedEntries;
  /** What the note says, from the list as it stands after. */
  said: (after: AgentsList | undefined) => string;
  acceptBilled?: string[];
}

interface Note { words: string; undo: { scope: string | null; entries: SavedEntries; revision: number } | null; key: number }
/** How long the note with Undo stays when nobody points at it. */
const NOTE_MS = 7_000;

/**
 * Every change of a list goes through here: it is saved whole, a refusal is said in words, a login billed for use is
 * asked about before work can reach it, and what was saved can be undone from the note that says so.
 */
export function useListChanges(): { change: (change: ListChange) => Promise<string | null>; say: (words: string) => void; pending: boolean; error: string | null; shown: ReactNode } {
  const save = useSaveAgents();
  const now = useAgentsListNow();
  const [note, setNote] = useState<Note | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ change: ListChange; answer: (outcome: string | null) => void } | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const said = useRef(0);
  const say = useCallback((words: string, undo: Note['undo'] = null) => { said.current += 1; setNote({ words, undo, key: said.current }); }, []);

  const put = async (change: ListChange): Promise<void> => {
    const { list, scope, entries, acceptBilled } = change;
    const before = scope === null || list.ownLists[scope] !== undefined ? kept(entriesOf(list, scope)) : null;
    await save.mutateAsync({ revision: list.revision, entries, ...(scope === null ? {} : { runnerId: scope }), ...(acceptBilled === undefined ? {} : { acceptBilled }) });
    const after = now();
    say(change.said(after), after === undefined ? null : { scope, entries: before, revision: after.revision });
  };

  /** Null once saved, else why it was not. */
  const change = async (next: ListChange): Promise<string | null> => {
    setError(null);
    setNote(null);
    try {
      await put(next);
      return null;
    } catch (failure) {
      const words = saveRefusalWords(failure);
      if (saveRefusal(failure) === 'billed_login_not_accepted') return await new Promise((answer) => { setAskError(null); setAsking({ change: next, answer }); });
      setError(words);
      return words;
    }
  };

  const undo = async ({ scope, entries, revision }: NonNullable<Note['undo']>) => {
    const list = now();
    setNote(null);
    setError(null);
    try {
      if (list === undefined) throw new Error('The list was not read.');
      await save.mutateAsync({ revision, entries, ...(scope === null ? {} : { runnerId: scope }) });
      say('Put back as it was');
    } catch (failure) {
      setError(saveRefusal(failure) === 'conflict' ? 'Someone else changed the list after you, so it wasn’t put back. It now shows their change.' : saveRefusalWords(failure));
    }
  };

  const settle = (outcome: string | null) => { asking?.answer(outcome); setAsking(null); };
  const billed = asking === null ? [] : billedLogins(asking.change);
  const accept = async () => {
    if (asking === null) return;
    try {
      await put({ ...asking.change, acceptBilled: [...new Set([...(asking.change.acceptBilled ?? []), ...billed.map((login) => login.id)])] });
      settle(null);
    } catch (failure) {
      setAskError(saveRefusalWords(failure));
    }
  };

  const shown = <>
    {note !== null && <NoteBar key={note.key} words={note.words} onUndo={note.undo === null ? undefined : () => void undo(note.undo!)} onDone={() => setNote(null)} />}
    <ConfirmDialog
      open={asking !== null}
      onOpenChange={(open) => { if (!open) settle('Nothing was changed.'); }}
      title="Let work use a login billed for use?"
      description={asking === null ? '' : `When work reaches ${billed.length === 0 ? 'a login on this list' : listed(billed.map((login) => login.name))}, on ${listed(runnersOf(asking.change.list, asking.change.scope).map((runner) => runner.name)) || 'any runner'}, it costs money without asking again.`}
      confirmLabel="Yes, save it"
      tone="primary"
      pending={save.isPending}
      error={askError}
      onConfirm={() => void accept()}
    />
  </>;
  return { change, say, pending: save.isPending, error, shown };
}

/** The logins billed for use that a changed list holds by an entry already known. */
function billedLogins({ list, entries }: ListChange) {
  const known = [...list.entries, ...Object.values(list.ownLists).flat()];
  const used = new Set((entries ?? []).map((entry) => known.find((each) => each.id === entry.id)?.loginId));
  return list.logins.filter((login) => login.pays === 'use' && used.has(login.id));
}

/** A short note at the foot of the screen, with a way to undo what it says. It stays while it is pointed at or holds the focus. */
function NoteBar({ words, onUndo, onDone }: { words: string; onUndo?: () => void; onDone: () => void }) {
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
