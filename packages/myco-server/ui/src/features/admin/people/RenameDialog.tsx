import { useState } from 'react';
import { INVITE_CONTROLS } from '@goondocks/myco-shared/member-protocol';
import { Button, Dialog, DialogContent, DialogFooter, Input } from '../../../design';
import { useAccessActions } from '../../../hooks/use-access';
import { nameProblem, renameRefusalWords } from './rename';

/** What a rename is for: its id, the name it shows, and whether that name is its own or a stand-in. */
export interface RenameTarget {
  id: string;
  name: string;
  named: boolean;
}

interface RenameWords { noun: string; title: (target: RenameTarget) => string; description: string; empty?: string; gone?: string }

const MACHINE: RenameWords = {
  noun: 'machine',
  title: (machine) => (machine.named ? `Rename ${machine.name}` : 'Name this machine'),
  description: `Its member sees this name on Today and on their sessions. Admins see it in the machine list on ${INVITE_CONTROLS.page} and on the machine’s own page. Other members see what it captured as its member’s work.`,
};
const PERSON: RenameWords = {
  noun: 'person',
  title: (person) => (person.named ? `Rename ${person.name}` : 'Name this person'),
  description: 'Everyone on this server sees this name, wherever their work or their machines are named. How they sign in stays the same.',
  empty: 'Give them a name.',
  gone: 'They are no longer on this server.',
};

interface RenameDialogProps { target: RenameTarget | null; onClose: () => void }

/** Rename a machine. */
export function RenameMachineDialog(props: RenameDialogProps) {
  const rename = useAccessActions().renameMachine;
  return <RenameDialog {...props} words={MACHINE} pending={rename.isPending} error={rename.error} reset={rename.reset}
    save={(machineId, name, onSuccess) => rename.mutate({ machineId, name }, { onSuccess })} />;
}

/** Rename a person. */
export function RenamePersonDialog(props: RenameDialogProps) {
  const rename = useAccessActions().renameMember;
  return <RenameDialog {...props} words={PERSON} pending={rename.isPending} error={rename.error} reset={rename.reset}
    save={(memberId, name, onSuccess) => rename.mutate({ memberId, name }, { onSuccess })} />;
}

interface RenameActs { words: RenameWords; pending: boolean; error: unknown; reset: () => void; save: (id: string, name: string, onSuccess: () => void) => void }

function RenameDialog({ target, onClose, ...acts }: RenameDialogProps & RenameActs) {
  // What one rename came to never shows on the next.
  const close = () => { acts.reset(); onClose(); };
  return (
    <Dialog open={target !== null} onOpenChange={(open) => { if (!open) close(); }}>
      {target !== null && <RenameBody key={target.id} target={target} onClose={close} {...acts} />}
    </Dialog>
  );
}

/** The name prefilled, checked as it is typed against the rule the server holds it to, and the server's refusal said in words. */
function RenameBody({ target, onClose, words, pending, error, reset, save }: { target: RenameTarget; onClose: () => void } & RenameActs) {
  const current = target.named ? target.name : '';
  const [draft, setDraft] = useState(current);
  const problem = nameProblem(draft, words.empty);
  const unchanged = draft.trim() === current;
  // An empty field says why only once something was typed, so the dialog does not open on a complaint.
  const shown = problem !== null && (draft !== '' || current !== '') ? problem : null;
  const submit = () => {
    if (problem === null && !unchanged && !pending) save(target.id, draft.trim(), onClose);
  };

  return (
    <DialogContent title={words.title(target)} description={words.description}>
      <form className="flex flex-col gap-s3" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <Input
          aria-label={`${words.noun.charAt(0).toUpperCase()}${words.noun.slice(1)} name`}
          autoFocus
          value={draft}
          aria-invalid={shown !== null}
          onChange={(event) => { setDraft(event.target.value); reset(); }}
        />
        {shown !== null && <p role="alert" className="t-small text-bad">{shown}</p>}
        {error != null && <p role="alert" className="t-small text-bad">{renameRefusalWords(error, words.gone)}</p>}
        <DialogFooter busy={pending}>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={problem !== null || unchanged} pending={pending}>{`${target.named ? 'Rename' : 'Name'} ${words.noun}`}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
