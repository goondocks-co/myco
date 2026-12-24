import { useCallback, useRef, useState, type ReactNode } from 'react';
import type { AgentEntry, AgentsList, SaveAgents } from '@goondocks/myco-shared/agents-list';
import { ConfirmDialog, NoteBar } from '../../../design';
import { billedLogins, saveRefusal, saveRefusalWords, useAgentsListNow, useSaveAgents } from '../../../hooks/use-agents';
import { listed } from '../../today/words';
import { entriesOf } from './words';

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

/**
 * Every change of a list goes through here: it is saved whole, a refusal is said in words, a login billed for use is
 * asked about before work can reach it, and what was saved can be undone from the note that says so.
 */
export function useListChanges(): { change: (change: ListChange) => Promise<string | null>; say: (words: string) => void; pending: boolean; error: string | null; shown: ReactNode } {
  const save = useSaveAgents();
  const now = useAgentsListNow();
  const [note, setNote] = useState<Note | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState<{ change: ListChange; billed: ReturnType<typeof billedLogins>; answer: (outcome: string | null) => void } | null>(null);
  const [askError, setAskError] = useState<string | null>(null);
  const said = useRef(0);
  const say = useCallback((words: string, undo: Note['undo'] = null) => { said.current += 1; setNote({ words, undo, key: said.current }); }, []);

  const put = async (change: ListChange): Promise<void> => {
    const { list, scope, entries, acceptBilled } = change;
    const before = scope === null || list.ownLists[scope] !== undefined ? kept(entriesOf(list, scope)) : null;
    const saved = await save.mutateAsync({ revision: list.revision, entries, ...(scope === null ? {} : { runnerId: scope }), ...(acceptBilled === undefined ? {} : { acceptBilled }) });
    // Undoing answers to this save's own revision, so it never takes back what someone else changed after it.
    say(change.said(now()), { scope, entries: before, revision: saved.revision });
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
      if (saveRefusal(failure) === 'billed_login_not_accepted') return await new Promise((answer) => { setAskError(null); setAsking({ change: next, billed: billedLogins(failure), answer }); });
      setError(words);
      return words;
    }
  };

  const undo = async ({ scope, entries, revision }: NonNullable<Note['undo']>) => {
    setNote(null);
    setError(null);
    try {
      await save.mutateAsync({ revision, entries, ...(scope === null ? {} : { runnerId: scope }) });
      say('Put back as it was');
    } catch (failure) {
      setError(saveRefusal(failure) === 'conflict' ? 'Someone else changed the list after you, so it wasn’t put back. It now shows their change.' : saveRefusalWords(failure));
    }
  };

  const settle = (outcome: string | null) => { asking?.answer(outcome); setAsking(null); };
  const billed = asking?.billed ?? [];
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
      description={asking === null ? '' : `When work reaches ${billed.length === 0 ? 'a login on this list' : listed(billed.map((login) => login.name))}, on ${listed([...new Set(billed.flatMap((login) => login.runners))]) || 'any runner'}, it costs money without asking again.`}
      confirmLabel="Yes, save it"
      tone="primary"
      pending={save.isPending}
      error={askError}
      onConfirm={() => void accept()}
    />
  </>;
  return { change, say, pending: save.isPending, error, shown };
}
