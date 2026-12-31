import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { captureFolderRefusal, DISMISSED_ROOTS_LEAF, HELD_CAPTURE_TTL_DAYS, MACHINE_SETTING_SPECS, planFolderRefusal, promptFileRootRefusal, QUIET_FOLDERS_LEAF } from '@goondocks/myco-shared/member-protocol';
import { Button, Dialog, DialogContent, DialogFooter, IconButton, Input } from '../../../design';
import { ApiError, fetchJson, postJson, putJson, refusedWords } from '../../../lib/api';
import type { EffectiveSetting } from '@goondocks/myco-shared/settings-contract';
import { X } from 'lucide-react';
import { useMemberNames } from '../members';
import { StoredValue } from '../StoredValue';
import { live } from '../../../lib/live';
import { thenRead } from '../../../lib/query-client';
import { agoWords } from '@goondocks/myco-shared/time-words';

/** The extra folders a machine's agents write plans to. */
export const PLAN_DIRS_LEAF = 'capture.plan_dirs';
/** The folders whose repositories a machine captures as soon as an agent works in one. */
export const AUTO_JOIN_ROOTS_LEAF = 'capture.auto_join_roots';

interface MachineLeaf extends Partial<EffectiveSetting> { leaf: string; configured: boolean; value: unknown; updatedAt: number | null; updatedBy: string | null; application?: 'applied' | 'pending' | 'unreported'; appliedValue?: unknown; nextEffective?: unknown; nextSource?: EffectiveSetting['source'] }

const settingsPath = (machineId: string) => `/api/machines/${encodeURIComponent(machineId)}/settings`;

function refusalWords(err: unknown): string {
  if (err instanceof ApiError) {
    if (err.status === 404) return 'This is no longer here, or it isn’t yours to change.';
    if (err.status === 400) {
      const detail: unknown = Reflect.get(Object(err.body), 'detail');
      return `The server could not accept those folders${typeof detail === 'string' ? `: ${detail}` : ''}.`;
    }
    if (err.status === 409) return 'This changed since the page read it. Review the current value before saving again.';
    return refusedWords(err);
  }
  return 'Could not reach the server.';
}

const asFolders = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);

/** One list of folders a machine holds, as the dialog offers it: its heading and words, and the rule each folder must pass. */
interface FolderField {
  leaf: 'capture.plan_dirs' | 'capture.prompt_file_roots' | 'capture.auto_join_roots' | 'capture.quiet_roots';
  title: string;
  note: string;
  none: string;
  addLabel: string;
  placeholder: string;
  refusal: (entry: string) => string | null;
}

const FIELDS: readonly FolderField[] = [
  {
    leaf: 'capture.prompt_file_roots',
    title: 'Extra prompt file folders',
    note: 'When a prompt names a text file in one of these folders, Myco may read the start of it and send that to your Myco server and AI provider, to pick memory that fits. Files in the project’s own folder and in temporary folders already count; no other folder does until you add it. Write each as ~/ and a folder.',
    none: 'None: only project and temporary folders.',
    addLabel: 'Prompt file folder to add',
    placeholder: '~/tasks',
    refusal: promptFileRootRefusal,
  },
  {
    leaf: AUTO_JOIN_ROOTS_LEAF,
    title: 'Folders it captures',
    note: 'A repository in one of these folders is captured as soon as an agent works in it, in the project that holds its remote or a new one. Anywhere else, a repository is captured only when you’re in the project that holds its remote. Any other waits in Needs you until it’s connected.',
    none: 'None: a repository waits in Needs you until it’s connected, unless you’re in the project that holds its remote.',
    addLabel: 'Folder to capture',
    placeholder: '~/code',
    refusal: captureFolderRefusal,
  },
  {
    leaf: 'capture.quiet_roots',
    title: 'Folders Myco never asks about',
    note: `A repository in one of these folders is never listed in Needs you or named to your agents. What they do there is held for ${HELD_CAPTURE_TTL_DAYS} days and then discarded, so connecting one later keeps only those days. In a folder it captures, a repository that can join a project by itself still does.`,
    none: 'None here. Every repository it doesn’t capture is listed in Needs you, unless you chose its folder there.',
    addLabel: 'Folder never to ask about',
    placeholder: '~/scratch',
    refusal: captureFolderRefusal,
  },
  {
    leaf: PLAN_DIRS_LEAF,
    title: 'Extra plan folders',
    note: 'Plans your agents write here are captured too, beside each agent’s own plan folder. A folder may be relative to each project, start with ~/, or be absolute.',
    none: 'None: only each agent’s own plan folder.',
    addLabel: 'Plan folder to add',
    placeholder: '~/notes/plans',
    refusal: planFolderRefusal,
  },
];

/**
 * One machine's capture and prompt-file permissions, offered to its member and applied at the next session start.
 */
export function MachineSettingsDialog({ machine, onClose }: { machine: { id: string; name: string } | null; onClose: () => void }) {
  return (
    <Dialog open={machine !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      {machine !== null && <SettingsBody key={machine.id} machine={machine} onClose={onClose} />}
    </Dialog>
  );
}

function FolderList({ field, stored, folders, refusedSave, onChange, onClear }: {
  field: FolderField; stored: MachineLeaf; folders: string[]; refusedSave: string | null; onChange: (next: string[]) => void; onClear: () => void;
}) {
  const nameOf = useMemberNames();
  const [draft, setDraft] = useState('');
  const [refused, setRefused] = useState<string | null>(null);
  const add = () => {
    const dir = draft.trim();
    const { maxChars, maxItems } = MACHINE_SETTING_SPECS[field.leaf];
    const why = dir === '' ? null
      : dir.length > maxChars ? `its path is ${dir.length} characters long, and a path here has at most ${maxChars}`
      : folders.length >= maxItems && !folders.includes(dir) ? `this list holds at most ${maxItems} folders; remove one first` : field.refusal(dir);
    setRefused(why);
    if (why !== null) return;
    if (dir !== '' && !folders.includes(dir)) onChange([...folders, dir]);
    setDraft('');
  };
  const changedBy = stored.configured ? nameOf(stored.updatedBy) : null;
  return (
    <section className="flex flex-col gap-s3" aria-label={field.title} data-machine-leaf={field.leaf}>
      <div className="flex flex-col gap-s1">
        <span className="t-body font-medium text-ink">{field.title}</span>
        <p className="t-small text-muted">{field.note}</p>
      </div>
      <ul className="flex flex-col gap-s1" aria-label={field.title}>
        {folders.map((dir) => (
          <li key={dir} className="flex items-center gap-s2">
            <span className="min-w-0 flex-1 break-all t-mono text-ink">{dir}</span>
            <IconButton size="sm" label={`Remove ${dir}`} onClick={() => onChange(folders.filter((d) => d !== dir))}>
              <X aria-hidden className="size-s4" />
            </IconButton>
          </li>
        ))}
        {folders.length === 0 && <li className="t-small text-muted">{field.none}</li>}
      </ul>
      <form className="flex items-center gap-s2" onSubmit={(event) => { event.preventDefault(); add(); }}>
        <Input aria-label={field.addLabel} className="t-mono" placeholder={field.placeholder} value={draft} onChange={(event) => setDraft(event.target.value)} />
        <Button type="submit" disabled={draft.trim() === ''}>Add</Button>
      </form>
      {refused !== null && <p role="alert" className="t-small text-bad">That folder can’t be used: {refused}.</p>}
      {refusedSave !== null && <p role="alert" className="t-small text-bad">Not saved: {refusedSave}</p>}
      {(stored.nextSource ?? stored.source) === 'default' && <p className="t-small text-muted">No folder is chosen here.</p>}
      {stored.reason && <p className="t-small text-muted">{stored.reason}</p>}
      {stored.application === 'pending' && <p className="t-small text-muted">This machine currently uses these folders: {asFolders(stored.effective ?? stored.appliedValue).join(', ') || 'none'}.</p>}
      {stored.configured && <StoredValue value={stored.stored ?? stored.value} />}
      {(stored.nextSource ?? stored.source) === 'invalid' && <Button variant="ghost" onClick={onClear}>Clear the stored value</Button>}
      {(stored.nextSource ?? stored.source) === 'invalid' && <p className="t-meta text-muted">Clearing leaves this list empty.</p>}
      {stored.configured && stored.updatedAt !== null && (
        <p className="t-meta text-faint">This value was changed{changedBy === null ? '' : ` by ${changedBy}`} {agoWords(stored.updatedAt, Date.now())}.</p>
      )}
    </section>
  );
}

/** What the viewer chose in Needs you never to be asked about, by name: single repositories, and whole folders. */
const CHOICES = [
  {
    leaf: QUIET_FOLDERS_LEAF, folder: true,
    title: 'Folders you chose in Needs you',
    none: 'None: you haven’t chosen a folder there.',
    note: 'Myco never asks about a repository in one of these, as for the folders above. Ask again to see those there the next time an agent works in one.',
  },
  {
    leaf: DISMISSED_ROOTS_LEAF, folder: false,
    title: 'Repositories Myco doesn’t ask about',
    none: 'None: you haven’t dismissed any repository from Needs you.',
    note: 'Dismissed from Needs you. Ask again to see one there the next time an agent works in it.',
  },
] as const;

/** One of those lists on this machine, each entry with a way to be asked again. */
function Unasked({ machineId, leaf, choice }: { machineId: string; leaf: MachineLeaf; choice: typeof CHOICES[number] }) {
  const client = useQueryClient();
  const restore = useMutation({
    mutationFn: (key: string) => postJson(`/api/uncaptured/${encodeURIComponent(machineId)}/${encodeURIComponent(key)}/restore`, choice.folder ? { folder: true } : {}),
    ...thenRead(() => client.invalidateQueries({ queryKey: ['machine-settings', machineId] })),
  });
  const entries = Object.entries((leaf.nextEffective ?? leaf.value ?? {}) as Record<string, string>).sort(([, a], [, b]) => a.localeCompare(b));
  return (
    <section aria-label={choice.title} className="flex flex-col gap-s2" data-machine-leaf={leaf.leaf}>
      <span className="t-body font-medium text-ink">{choice.title}</span>
      <p className="t-small text-muted">{entries.length === 0 ? choice.none : choice.note}</p>
      {entries.length > 0 && <ul className="flex flex-col gap-s1">
        {entries.map(([rootKey, label]) => (
          <li key={rootKey} className="flex items-center justify-between gap-s3 t-body text-ink">
            <span className="min-w-0 truncate">{label}</span>
            <Button size="sm" variant="ghost" pending={restore.isPending && restore.variables === rootKey} onClick={() => restore.mutate(rootKey)}>Ask again about {label}</Button>
          </li>
        ))}
      </ul>}
      {restore.error && <p role="alert" className="t-small text-bad">Not changed: {refusalWords(restore.error)}</p>}
    </section>
  );
}

function SettingsBody({ machine, onClose }: { machine: { id: string; name: string }; onClose: () => void }) {
  const client = useQueryClient();
  const settings = useQuery({
    queryKey: ['machine-settings', machine.id],
    queryFn: ({ signal }) => fetchJson<{ leaves: MachineLeaf[] }>(settingsPath(machine.id), signal),
    ...live('still'),
  });
  // A leaf the server does not list is not offered: it would be a setting this server cannot hold.
  const fields = FIELDS.flatMap((field) => {
    const stored = settings.data?.leaves.find((l) => l.leaf === field.leaf);
    return stored === undefined ? [] : [{ field, stored }];
  });
  // Unsaved edits, by leaf: each stays until its own save is accepted, whatever another list's save is answered.
  const [edits, setEdits] = useState<Record<string, string[]>>({});
  const [refusals, setRefusals] = useState<Record<string, string>>({});
  const foldersOf = (leaf: string, stored: MachineLeaf) => edits[leaf] ?? asFolders(Object.hasOwn(stored, 'nextEffective') ? stored.nextEffective : Object.hasOwn(stored, 'effective') ? stored.effective : stored.value);
  const changed = fields.filter(({ field, stored }) => JSON.stringify(foldersOf(field.leaf, stored)) !== JSON.stringify(asFolders(Object.hasOwn(stored, 'nextEffective') ? stored.nextEffective : Object.hasOwn(stored, 'effective') ? stored.effective : stored.value)));
  const save = useMutation({
    mutationFn: async (writes: Array<{ leaf: string; value: string[] }>) => {
      const answers: Array<{ leaf: string; refused: string | null }> = [];
      for (const write of writes) {
        try {
          await putJson<{ applied: boolean }>(`${settingsPath(machine.id)}/${write.leaf}`, { value: write.value });
          answers.push({ leaf: write.leaf, refused: null });
        } catch (err) {
          answers.push({ leaf: write.leaf, refused: refusalWords(err) });
        }
      }
      return answers;
    },
    // A refused list says so at once. A saved one is read back before its edit is let go, so it does not show the value it replaced.
    onSuccess: async (answers, writes) => {
      setRefusals(Object.fromEntries(answers.flatMap((a) => (a.refused === null ? [] : [[a.leaf, a.refused]]))));
      await client.invalidateQueries({ queryKey: ['machine-settings', machine.id] });
      const saved = new Map(writes.filter(write => answers.some(answer => answer.leaf === write.leaf && answer.refused === null)).map(write => [write.leaf, write.value]));
      setEdits((current) => Object.fromEntries(Object.entries(current).filter(([leaf, value]) => saved.get(leaf) !== value)));
    },
  });

  const clear = useMutation({
    mutationFn: (leaf: string) => putJson(`${settingsPath(machine.id)}/${leaf}`, { value: null, reset: true }),
    ...thenRead(() => client.invalidateQueries({ queryKey: ['machine-settings', machine.id] })),
  });
  const connections = settings.data?.leaves.find((leaf) => leaf.leaf === 'capture.connect_roots');
  const connectedCount = Object.keys((connections?.nextEffective ?? connections?.effective ?? connections?.value ?? {}) as object).length;
  const cachedCount = Object.keys((connections?.effective ?? connections?.appliedValue ?? {}) as object).length;

  return (
    <DialogContent title={`Settings for ${machine.name}`} description="Which folders this machine captures and reads. It picks up a change the next time an agent session starts on it.">
      {settings.error ? <p role="alert" className="t-small text-bad">{refusalWords(settings.error)}</p> : (
        <div className="flex flex-col gap-s5">
          {fields.map(({ field, stored }) => (
            <FolderList
              key={field.leaf}
              field={field}
              stored={stored}
              folders={foldersOf(field.leaf, stored)}
              refusedSave={refusals[field.leaf] ?? null}
              onChange={(next) => setEdits(current => ({ ...current, [field.leaf]: next }))}
              onClear={() => clear.mutate(field.leaf)}
            />
          ))}
          {connections && <section aria-label="Connected repositories" className="flex flex-col gap-s2">
            <span className="t-body font-medium text-ink">Connected repositories</span>
            <p className="t-small text-muted">{connectedCount} {connectedCount === 1 ? 'repository was' : 'repositories were'} connected from Needs you.</p>
            {connections.reason && <p className="t-small text-muted">{connections.reason}</p>}
            {connections.application === 'pending' && <p className="t-small text-muted">Until its next session start, this machine still uses its earlier list of {cachedCount} {cachedCount === 1 ? 'repository' : 'repositories'}.</p>}
            {connections.configured && <StoredValue value={connections.stored ?? connections.value} />}
            <StoredValue summary="At next session start" value={connections.nextEffective ?? connections.effective ?? connections.value} />
            {connections.application !== 'unreported' && connections.appliedValue !== undefined && <StoredValue summary="What it uses now" value={connections.effective ?? connections.appliedValue} />}
            {(connections.nextSource ?? connections.source) === 'invalid' && <Button variant="ghost" pending={clear.isPending} onClick={() => clear.mutate(connections.leaf)}>Remove entries that no longer apply</Button>}
          </section>}
          {CHOICES.map((choice) => {
            const held = settings.data?.leaves.find((leaf) => leaf.leaf === choice.leaf);
            return held && <Unasked key={choice.leaf} machineId={machine.id} leaf={held} choice={choice} />;
          })}
          {clear.error && <p role="alert" className="t-small text-bad">Not cleared: {refusalWords(clear.error)}</p>}
          <DialogFooter>
            <Button variant="ghost" onClick={onClose}>Close</Button>
            <Button
              variant="primary"
              disabled={changed.length === 0}
              pending={save.isPending}
              onClick={() => save.mutate(changed.map(({ field, stored }) => ({ leaf: field.leaf, value: foldersOf(field.leaf, stored) })))}
            >
              Save folders
            </Button>
          </DialogFooter>
        </div>
      )}
    </DialogContent>
  );
}
