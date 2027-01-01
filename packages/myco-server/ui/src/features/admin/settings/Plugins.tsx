import { useRef, useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { PluginManifest } from '@goondocks/myco-shared/activity/contract';
import { idStays, idTaken, readManifest, type ManifestRead } from '@goondocks/myco-shared/activity/manifest';
import { MYCO, type SavedPlugin } from '@goondocks/myco-shared/activity/plugins';
import { Button, Card, ChipGroup, EmptyState, ErrorState, ExternalLink, focusRing, NoteBar, ReadState, Textarea } from '../../../design';
import { PLUGINS_KEY, PLUGINS_PATH, usePluginList } from '../../../hooks/use-plugins';
import { ApiError, deleteJson, putJson } from '../../../lib/api';
import { cn } from '../../../lib/cn';
import { AdminSection, RowCard } from '../AdminFrame';
import { useMemberNames } from '../members';

const GUIDE = 'https://myco.sh/plugins';
const asText = (manifest: PluginManifest) => JSON.stringify(manifest, null, 2);

/** What a manifest is told here, as the server would tell it on saving. */
function judged(text: string, live: readonly PluginManifest[], replaces: string | null): ManifestRead {
  const others = live.filter(({ id }) => id !== replaces);
  const read = readManifest(text, [MYCO, ...others]);
  if ('problems' in read) return read;
  const { id } = read.plugin;
  return replaces !== null && id !== replaces ? { problems: [idStays(replaces)] } : others.some((other) => other.id === id) ? { problems: [idTaken(id)] } : read;
}

function Fact({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-s1 sm:flex-row sm:gap-s4">
      <dt className="shrink-0 t-small text-muted sm:w-[120px]">{term}</dt>
      <dd className="min-w-0 t-small text-ink">{children}</dd>
    </div>
  );
}

/** What a plugin adds to Myco, read from its manifest. */
function Adds({ manifest: { recognise: { servers = [], commands = [] }, show, messages, lineage } }: { manifest: PluginManifest }) {
  const words = [...new Set(Object.values(show?.actions ?? {}))];
  return (
    <dl className="flex flex-col gap-s3">
      {servers.length > 0 && <Fact term={servers.length > 1 ? 'MCP servers' : 'MCP server'}><span className="t-mono break-words">{servers.join(', ')}</span></Fact>}
      {commands.length > 0 && <Fact term={commands.length > 1 ? 'Commands' : 'Command'}><span className="t-mono break-words">{commands.join(', ')}</span></Fact>}
      <Fact term="What it says">{words.length === 0 ? 'Only how often it was used' : <ChipGroup items={words} />}</Fact>
      {messages !== undefined && <Fact term="Messages">Shows each message it brings into a session as its sender’s prompt</Fact>}
      {lineage !== undefined && <Fact term="Sessions">Shows which sessions handed each other work</Fact>}
    </dl>
  );
}

/** What the form was opened on. A plugin is saved over the list as it was then, so nobody else's change is lost. */
interface Editing { text: string; replaces: PluginManifest | null; revision: number }

/** Why the server kept the plugins as they were. */
function Refused({ error }: { error: Error }) {
  const { reason, problems } = (error instanceof ApiError ? error.body : null) as { reason?: string; problems?: string[] } | null ?? {};
  if (reason === 'manifest') return <Faults problems={problems ?? []} />;
  const words = reason === 'conflict' ? 'The plugins changed while this was open, so nothing was saved. Copy what you wrote, cancel, and open it again.'
    : reason === 'too_many' ? 'This server has as many plugins as it can have. Remove one first.' : reason === 'not_found' ? 'This plugin was removed. Nothing was saved.' : null;
  return words === null ? <ErrorState error={error} /> : <p role="alert" className="t-small text-bad">{words}</p>;
}

const Faults = ({ problems }: { problems: readonly string[] }) => (
  <div className="flex flex-col gap-s2" data-plugin-faults="">
    <p className="t-small font-medium text-bad">Myco can’t use this manifest yet</p>
    <ul className="flex list-disc flex-col gap-s1 pl-s5 t-small text-ink">{problems.map((problem) => <li key={problem} className="break-words">{problem}</li>)}</ul>
  </div>
);

/** The form a plugin is added or edited in: its manifest, and what Myco makes of it while it is written. */
function PluginForm({ editing: { text: start, replaces }, live, save, onCancel }: {
  editing: Editing; live: readonly PluginManifest[]; save: { mutate: (text: string) => void; isPending: boolean; error: Error | null }; onCancel: () => void;
}) {
  const [text, setText] = useState(start);
  const file = useRef<HTMLInputElement>(null);
  const read = text.trim() === '' ? null : judged(text, live, replaces?.id ?? null);
  return (
    <Card className="flex flex-col gap-s4" data-plugin-form="">
      <h3 className="t-h3 text-ink">{replaces === null ? 'Add a plugin' : `Edit ${replaces.name}`}</h3>
      <p className="max-w-measure t-small text-muted">A plugin is one manifest. The tool’s maker may offer it, or you write it yourself. <ExternalLink href={GUIDE}>How to write one</ExternalLink></p>
      <div className="flex flex-col gap-s2">
        <label htmlFor="plugin-manifest" className="t-small font-medium text-ink">Manifest</label>
        <Textarea id="plugin-manifest" rows={12} spellCheck={false} autoFocus placeholder="Paste the manifest here" className="t-mono" value={text} onChange={(event) => setText(event.target.value)} />
        <div className="flex flex-wrap gap-s2">
          <input ref={file} type="file" accept=".json,application/json" hidden aria-label="Manifest file"
            onChange={(event) => { const [chosen] = event.target.files ?? []; event.target.value = ''; void chosen?.text().then(setText); }} />
          <Button size="sm" onClick={() => file.current?.click()}>Choose a file</Button>
          <Button size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
        </div>
      </div>
      <div aria-live="polite" className="flex flex-col gap-s4">
        {read !== null && ('problems' in read ? (
          <Faults problems={read.problems} />
        ) : (
          <>
            <p className="t-small font-medium text-ink">{read.plugin.name}: Myco can use this manifest</p>
            <Adds manifest={read.plugin} />
            <p className="max-w-measure t-small text-muted">{replaces === null ? 'This counts for what agents do from now on. Sessions so far stay as they are.' : 'Changed words show in earlier sessions too. Everything else counts from now on.'}</p>
            <div><Button variant="primary" disabled={save.isPending} onClick={() => save.mutate(text)}>{replaces === null ? `Add ${read.plugin.name}` : 'Save'}</Button></div>
          </>
        ))}
      </div>
      {save.error !== null && <Refused error={save.error} />}
    </Card>
  );
}

function PluginRow({ plugin: { manifest, addedBy }, open, onOpen, onEdit, remove }: {
  plugin: SavedPlugin; open: boolean; onOpen: () => void; onEdit: () => void; remove: { mutate: (manifest: PluginManifest) => void; isPending: boolean };
}) {
  const [removing, setRemoving] = useState(false);
  const by = useMemberNames()(addedBy);
  const { id, name } = manifest;
  return (
    <div className="flex flex-col gap-s4 px-s4 py-s4" data-plugin={id}>
      <div className="flex items-start justify-between gap-s4">
        <div className="flex min-w-0 flex-col gap-s1">
          <span className="t-body font-medium text-ink break-words">{name}</span>
          {by !== null && <span className="t-small text-muted">Added by {by}</span>}
        </div>
        <Button size="sm" variant="ghost" aria-expanded={open} aria-label={`${open ? 'Close' : 'Open'} ${name}`} onClick={() => { setRemoving(false); onOpen(); }}>{open ? 'Close' : 'Open'}</Button>
      </div>
      {open && (
        <>
          <Adds manifest={manifest} />
          <div className="flex min-w-0 flex-col gap-s2">
            <h4 className="t-small font-medium text-ink">Manifest</h4>
            <pre tabIndex={0} aria-label={`${name}’s manifest`} className={cn('max-h-[360px] overflow-auto rounded-control border border-line bg-page px-s3 py-s2 t-mono text-ink-2', focusRing)}>{asText(manifest)}</pre>
          </div>
          {removing && <p className="max-w-measure t-small text-ink">Remove {name}? From then on its calls appear under their own names. Sessions so far keep their words.</p>}
          <div className="flex flex-wrap gap-s2">
            {removing ? (
              <>
                <Button size="sm" variant="danger" disabled={remove.isPending} onClick={() => remove.mutate(manifest)}>Remove</Button>
                <Button size="sm" onClick={() => setRemoving(false)}>Keep it</Button>
              </>
            ) : (
              <>
                <Button size="sm" onClick={onEdit}>Edit</Button>
                <Button size="sm" onClick={() => setRemoving(true)}>Remove</Button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** Settings → Plugins: the other tools this server is extended with, each by its manifest. */
export function Plugins() {
  const client = useQueryClient();
  const list = usePluginList();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [said, setSaid] = useState<string | null>(null);
  const revision = list.data?.revision ?? 0;
  const held = (list.data?.plugins ?? []).filter(({ removedAt }) => removedAt === null);
  const settle = () => client.invalidateQueries({ queryKey: PLUGINS_KEY });
  const save = useMutation({
    mutationFn: (manifest: string) => putJson<{ id: string }>(PLUGINS_PATH, { manifest, replaces: editing?.replaces?.id ?? null, revision: editing?.replaces == null ? revision : editing.revision }),
    onSuccess: ({ id }, manifest) => {
      const { name } = JSON.parse(manifest) as PluginManifest;
      setSaid(editing?.replaces == null ? `${name} is added. It counts from the next call on.` : `${name} is saved. It counts from the next call on.`);
      setOpen(id);
      setEditing(null);
    },
    onSettled: settle,
  });
  const remove = useMutation({
    mutationFn: ({ id }: PluginManifest) => deleteJson(`${PLUGINS_PATH}/${id}?revision=${revision}`),
    onSuccess: (_, { name }) => setSaid(`${name} is removed.`),
    onSettled: settle,
  });
  const begin = (next: Editing | null) => { save.reset(); remove.reset(); setEditing(next); };
  return (
    <AdminSection id="plugins" title="Plugins" description="Plugins extend Myco with the other tools you use."
      actions={editing === null && <Button variant="primary" onClick={() => begin({ text: '', replaces: null, revision })}>Add a plugin</Button>}>
      {editing !== null && <PluginForm key={editing.replaces?.id ?? ''} editing={editing} live={held.map(({ manifest }) => manifest)} save={save} onCancel={() => begin(null)} />}
      {remove.error !== null && <Refused error={remove.error} />}
      <ReadState data={list.data} pending={list.isPending} error={list.error} onRetry={() => void list.refetch()} label="this server’s plugins">
        {() => held.length === 0 ? editing === null && <EmptyState title="No plugins yet." /> : (
          <RowCard label="Plugins">
            {held.map((plugin) => (
              <PluginRow key={plugin.manifest.id} plugin={plugin} open={open === plugin.manifest.id} onOpen={() => setOpen(open === plugin.manifest.id ? null : plugin.manifest.id)}
                onEdit={() => begin({ text: asText(plugin.manifest), replaces: plugin.manifest, revision })} remove={remove} />
            ))}
          </RowCard>
        )}
      </ReadState>
      {said !== null && <NoteBar words={said} onDone={() => setSaid(null)} />}
    </AdminSection>
  );
}
