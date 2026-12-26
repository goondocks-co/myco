import { HELD_CAPTURE_TTL_DAYS, REPOSITORY_HELD } from '@goondocks/myco-shared/member-protocol';
import { connectRefusal } from '@goondocks/myco-shared/vocabulary';
import { useId, useState } from 'react';
import { ActionLink, Button, Dialog, DialogContent, DialogFooter, ErrorState, HealthDot, Input, Select, ShowMore } from '../../design';
import { useConnectUncaptured, useDismissUncaptured } from '../../hooks/use-uncaptured';
import { ApiError } from '../../lib/api';
import { PROJECTS_PATH } from '../../routes/nav';
import type { ConnectRefusalCode, UncapturedGroup, UncapturedList, UncapturedRemoteless, UncapturedRootItem } from './wire';
import { count, repositoryMachine, repositoryWords, waitingName } from './words';

const TONE_LABEL = { warn: 'Not captured yet', bad: 'Work there isn’t being kept' } as const;

/** The project choice that leaves it to Myco: the project its remote belongs to, or a new one. */
const MYCO_CHOOSES = 'myco-chooses';

/** A project a repository can be connected to. */
export interface ConnectTarget {
  projectId: string;
  name: string;
}

/** What a viewer is told once a repository is connected: its machine picks it up at the next agent session there. */
export function connectedWords(item: UncapturedRootItem): string {
  const machine = repositoryMachine(item);
  return `${waitingName(item)} is connected. ${machine.charAt(0).toUpperCase()}${machine.slice(1)} starts capturing it at the next agent session there.`;
}

/** The words for each refusal the server names by its code. */
const REFUSAL_WORDS: Readonly<Record<ConnectRefusalCode, string>> = {
  archived: 'The project it belongs to is archived. An admin can restore it from Projects.',
  remote_bound: 'Another project already holds its remote. Choose “Let Myco choose” to connect it there.',
  auto_create_off: 'You can’t start a new project here. Choose an existing project for it.',
  repository_held: REPOSITORY_HELD,
};

/** The codes that name only the kind of refusal, whose reason is written for an operator. */
const GENERAL_REFUSALS: ReadonlySet<string | undefined> = new Set([undefined, 'bad_request', 'not_found', 'forbidden', 'conflict']);

/** The server's own sentence for a refusal a newer server names by a code this page does not know; null for any other failure. */
function newerRefusalWords(error: ApiError): string | null {
  if (error.status >= 500 || GENERAL_REFUSALS.has(error.code)) return null;
  const reason: unknown = Reflect.get(Object(error.body), 'reason');
  return typeof reason === 'string' && reason.trim() !== '' ? reason : null;
}

/** A refused connect in words, by the code the server names it with; the server's own words only for a code this page does not know. */
export function refusalWords(error: unknown): string {
  if (error instanceof ApiError) {
    if (connectRefusal.has(error.code)) return REFUSAL_WORDS[error.code];
    const newer = newerRefusalWords(error);
    if (newer !== null) return newer;
    if (error.status === 403) return 'Only the member this machine belongs to can connect its repositories.';
    if (error.status === 404) return 'Myco couldn’t connect it: the repository, its machine or the project has changed. Refresh and try again.';
    if (error.status === 400) return 'Myco couldn’t connect it to that project. Choose another.';
  }
  return 'Myco couldn’t connect it just now. Try again.';
}

/** Where a waiting repository lies: the folders around it that its machine named, or nothing where it named none. */
function PlaceLine({ item }: { item: UncapturedRootItem }) {
  return item.place === null ? null : <p className="t-meta text-muted wrap-anywhere" data-place="">…/{item.place}/{item.label}</p>;
}

/** One repository the viewer's own machine is not capturing yet: the problem, where it lies, why, what is kept meanwhile, and a way to connect it, or to stop asking about it or a folder around it. */
export function RepositoryItem({ item, folders = [], now, admin, onConnect }: {
  item: UncapturedRootItem; folders?: readonly UncapturedGroup[]; now: number; admin: boolean; onConnect: (item: UncapturedRootItem) => void;
}) {
  const words = repositoryWords(item, now);
  // An archived project holds it: nothing connects it until an admin restores that project.
  const archived = item.reason === 'archived';
  return (
    <li className="flex gap-s3 border-t border-line pt-s3 first:border-t-0 first:pt-0" data-needs-you-item={words.tone} data-repository="">
      <span className="flex h-lh shrink-0 items-center t-body"><HealthDot tone={words.tone} label={TONE_LABEL[words.tone]} /></span>
      <div className="flex min-w-0 flex-col gap-s1">
        <p className="t-body font-medium text-ink break-words">{words.title}</p>
        <PlaceLine item={item} />
        <p className="t-small text-muted">{words.detail} {words.held}</p>
        <p className="t-meta text-faint">{words.seen}</p>
        {archived
          ? admin && <ActionLink to={PROJECTS_PATH}>Open Projects →</ActionLink>
          : <div><Button size="sm" onClick={() => onConnect(item)}>Connect {waitingName(item)}</Button></div>}
        <DismissControls item={item} machine={repositoryMachine(item)} />
        {folders.length > 0 && <ul className="flex flex-col gap-s1">{folders.map((folder) => <NeverAskFolder key={folder.folder.key} group={folder} />)}</ul>}
      </div>
    </li>
  );
}

/** A refused dismissal in words, by what the server answered; its own words only for a code this page does not know. */
function dismissRefusalWords(error: unknown): string {
  if (error instanceof ApiError && error.code === 'dismissed_list') return 'This machine’s list of dismissed repositories can’t take any more. Ask again about some on the machine’s page first.';
  const newer = error instanceof ApiError ? newerRefusalWords(error) : null;
  if (newer !== null) return newer;
  if (error instanceof ApiError && error.status === 404) return 'It’s no longer waiting: it was connected or dismissed already, or its machine left.';
  if (error instanceof ApiError && error.status === 400) return 'Myco couldn’t use that folder. Start it with ~/ or / and name a folder below it.';
  return 'Myco couldn’t dismiss it just now. Try again.';
}

/**
 * Stop being asked about a repository: this one alone, or every repository under a folder on its machine. Nothing it
 * holds is discarded, and connecting it later still delivers what was kept.
 */
function DismissControls({ item, machine }: { item: UncapturedRootItem; machine: string }) {
  const dismiss = useDismissUncaptured();
  const [asking, setAsking] = useState(false);
  const [folder, setFolder] = useState('');
  const field = useId();
  return (
    <div className="flex flex-col gap-s2" data-dismiss="">
      <div className="flex flex-wrap gap-s2">
        <Button size="sm" variant="ghost" pending={dismiss.isPending && !asking} onClick={() => dismiss.mutate({ item })}>Dismiss</Button>
        <Button size="sm" variant="ghost" aria-expanded={asking} onClick={() => setAsking(!asking)}>Never ask about a folder…</Button>
      </div>
      {asking && (
        <form className="flex flex-col gap-s2" onSubmit={(event) => { event.preventDefault(); if (folder.trim() !== '') dismiss.mutate({ item, folder: folder.trim() }); }}>
          <label htmlFor={field} className="t-small font-medium text-ink">Never ask about anything under this folder</label>
          <Input id={field} value={folder} onChange={(event) => setFolder(event.target.value)} placeholder="~/scratch" autoComplete="off" spellCheck={false} />
          <p className="t-small text-muted">The folder as it is on {machine}, starting with ~/ or /. Myco stops asking about {item.label} and every other repository under it. In a folder it captures, one that can join a project by itself still does.</p>
          <div><Button type="submit" size="sm" pending={dismiss.isPending && asking} disabled={folder.trim() === ''}>Never ask</Button></div>
        </form>
      )}
      {dismiss.error !== null && <p role="alert" className="t-small text-bad">{dismissRefusalWords(dismiss.error)}</p>}
    </div>
  );
}

/** What waits, as the viewer is asked about it: the folders with no git remote as one a machine, each repository, and the folders around that hold many. */
export type Waiting = Pick<UncapturedList, 'items' | 'groups' | 'remoteless'>;

/** The waiting repositories past those read so far: whether there are any, and reading the next of them. */
export interface RestOfWaiting {
  hasMore: boolean;
  pending: boolean;
  /** Why the next of them could not be read. */
  error: unknown;
  more: () => void;
}

/** How many of the waiting repositories are shown, and the way to the next of them, again after a read that failed. */
function MoreWaiting({ rest, shown, total }: { rest: RestOfWaiting; shown: number; total: number }) {
  return <>
    {rest.error !== null && <ErrorState error={rest.error} />}
    {(rest.hasMore || rest.pending) && <ShowMore shown={shown} total={total} noun="repositories" hasMore={rest.hasMore} pending={rest.pending} onMore={rest.more} />}
  </>;
}

/** The machines asked about their folders with no git remote as one: those where two or more wait. */
export const remotelessGroups = ({ remoteless }: Pick<Waiting, 'remoteless'>): UncapturedRemoteless[] => remoteless.filter(({ repositories }) => repositories > 1);

/** The repositories asked about one by one: each with a git remote, and a folder with none that waits alone on its machine. */
export function loneRepositories(waiting: Pick<Waiting, 'items' | 'remoteless'>): UncapturedRootItem[] {
  const grouped = new Set(remotelessGroups(waiting).map(({ machineId }) => machineId));
  return waiting.items.filter((item) => item.remote !== null || !grouped.has(item.machineId));
}

/** How many of a group's repositories are losing work, as a sentence, or nothing when none is. */
function losingWords(losing: number, of: number): string {
  if (losing === 0) return '';
  const which = losing < of ? `${losing} of them` : of === 2 ? 'both' : 'all of them';
  return `Work in ${which} isn’t being kept. `;
}

/** The title "Needs you" gives two or more repositories Myco isn't capturing yet, as one line. */
export const repositoriesTitle = ({ waiting }: UncapturedList): string => `${count(waiting.repositories, 'repository', 'repositories')} aren’t being captured yet`;

/** The title of a machine's folders with no git remote. */
export const remotelessTitle = (group: UncapturedRemoteless): string => `${count(group.repositories, 'folder')} with no git remote on ${repositoryMachine(group)}`;

/** A refused choice of a folder in words, by what the server answered, never by its own words. */
function folderRefusalWords(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) return 'The repositories waiting there have changed. Refresh and try again.';
  if (error instanceof ApiError && error.status === 400) return 'This machine holds as many folders as it can. Remove one from its settings first.';
  return 'Myco couldn’t save that just now. Try again.';
}

/** Never ask about one folder that holds many waiting repositories, which ends it for every one there now and later. */
function NeverAskFolder({ group }: { group: UncapturedGroup }) {
  const dismiss = useDismissUncaptured();
  const name = waitingName({ label: group.folder.name, within: group.within });
  const remotes = group.repositories - group.withoutRemote;
  return (
    <li className="flex flex-col gap-s1" data-never-ask="">
      <div className="flex flex-wrap items-center gap-x-s3 gap-y-s1">
        <Button size="sm" pending={dismiss.isPending} onClick={() => dismiss.mutate({ item: group, folderKey: group.folder.key })}>Never ask about {name}</Button>
        <span className="t-small text-muted">{group.repositories} waiting there{remotes > 0 && group.withoutRemote > 0 ? `, ${remotes} of them with a git remote` : ''}</span>
      </div>
      {dismiss.error !== null && <p role="alert" className="t-small text-bad">{folderRefusalWords(dismiss.error)}</p>}
    </li>
  );
}

const NEVER_ASK_NOTE = 'Myco stops asking about everything in that folder, now and later. To undo it, choose Change folders on the machine’s page.';

/** One folder with no git remote: its name, where it lies, when an agent was last there, and what to do about it. */
function RemotelessRow({ item, now, onConnect }: { item: UncapturedRootItem; now: number; onConnect: (item: UncapturedRootItem) => void }) {
  const words = repositoryWords(item, now);
  return (
    <li className="flex flex-col gap-s1 border-t border-line pt-s2" data-repository="">
      <p className="t-small font-medium text-ink break-words">{waitingName(item)}</p>
      <PlaceLine item={item} />
      <p className="t-meta text-faint">{words.seen}{item.held === 'held' ? '' : ` ${words.held}`}</p>
      <div className="flex flex-wrap items-start gap-s2">
        <Button size="sm" onClick={() => onConnect(item)}>Connect {waitingName(item)}</Button>
        <DismissControls item={item} machine={repositoryMachine(item)} />
      </div>
    </li>
  );
}

/**
 * The folders with no git remote on one machine, as one thing that needs the viewer: dismiss them all, or show them to
 * act on each, or on a folder that holds many of them. `rest` is those not read yet, where nothing around it reads them.
 */
export function RemotelessGroup({ group, folders, items, rest, now, onConnect }: {
  group: UncapturedRemoteless; folders: readonly UncapturedGroup[]; items: readonly UncapturedRootItem[]; rest?: RestOfWaiting; now: number; onConnect: (item: UncapturedRootItem) => void;
}) {
  const dismiss = useDismissUncaptured();
  const [open, setOpen] = useState(false);
  const title = useId();
  const tone = group.losing > 0 ? 'bad' : 'warn';
  return (
    <li className="flex gap-s3 border-t border-line pt-s3 first:border-t-0 first:pt-0" data-needs-you-item={tone} data-remoteless="">
      <span className="flex h-lh shrink-0 items-center t-body"><HealthDot tone={tone} label={TONE_LABEL[tone]} /></span>
      <div className="flex min-w-0 flex-1 flex-col gap-s2">
        <p id={title} className="t-body font-medium text-ink break-words">{remotelessTitle(group)}</p>
        <p className="t-small text-muted">{losingWords(group.losing, group.repositories)}Myco can’t tell which project they belong to, so none is captured. Work there is held for {HELD_CAPTURE_TTL_DAYS} days and then discarded.</p>
        <div className="flex flex-wrap gap-s2">
          <Button size="sm" aria-describedby={title} pending={dismiss.isPending} onClick={() => dismiss.mutate({ item: group, withoutRemote: true })}>Dismiss all {group.repositories}</Button>
          <Button size="sm" variant="ghost" aria-describedby={title} aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Hide them' : 'Show them'}</Button>
        </div>
        {dismiss.error !== null && <p role="alert" className="t-small text-bad">{dismissRefusalWords(dismiss.error)}</p>}
        {open && <>
          {folders.length > 0 && <div className="flex flex-col gap-s2">
            <ul className="flex flex-col gap-s2" aria-label="Folders that hold many of them">
              {folders.map((folder) => <NeverAskFolder key={folder.folder.key} group={folder} />)}
            </ul>
            <p className="t-small text-muted">{NEVER_ASK_NOTE}</p>
          </div>}
          <ul className="flex flex-col gap-s2" aria-labelledby={title}>
            {items.map((item) => <RemotelessRow key={item.rootKey} item={item} now={now} onConnect={onConnect} />)}
          </ul>
          {rest !== undefined && <MoreWaiting rest={rest} shown={items.length} total={group.repositories} />}
          {rest?.hasMore !== true && items.length < group.repositories && <p className="t-small text-muted">{items.length === 0 ? 'These are older than the ones listed here.' : `These are the ${items.length} most recent.`} The machine’s page lists every one.</p>}
        </>}
      </div>
    </li>
  );
}

/** What a machine's group of folders with no git remote shows: the ones read so far, and the folders that hold many of them. */
export const remotelessOf = (waiting: Waiting, { machineId }: UncapturedRemoteless): { items: UncapturedRootItem[]; folders: UncapturedGroup[] } => ({
  items: waiting.items.filter((item) => item.machineId === machineId && item.remote === null),
  folders: waiting.groups.filter((group) => group.machineId === machineId && group.withoutRemote > 0),
});

/** Every waiting repository as the viewer is asked about it: each with a git remote by itself, then each machine's folders with none as one. */
export function WaitingItems({ waiting, now, admin, onConnect }: { waiting: Waiting; now: number; admin: boolean; onConnect: (item: UncapturedRootItem) => void }) {
  return <>
    {loneRepositories(waiting).map((item) => (
      <RepositoryItem key={`${item.machineId}:${item.rootKey}`} item={item} now={now} admin={admin} onConnect={onConnect}
        folders={waiting.groups.filter((group) => group.machineId === item.machineId && item.groups.includes(group.folder.key))} />
    ))}
    {remotelessGroups(waiting).map((group) => <RemotelessGroup key={group.machineId} group={group} {...remotelessOf(waiting, group)} now={now} onConnect={onConnect} />)}
  </>;
}

/**
 * Two or more repositories Myco isn't capturing yet, as one thing that needs the viewer: how many, whether any machine
 * has stopped keeping work, and a Review that lists each with its way to connect or dismiss it.
 */
export function RepositoryGroup({ waiting, rest, now, admin, onConnect }: {
  waiting: UncapturedList; rest: RestOfWaiting; now: number; admin: boolean; onConnect: (item: UncapturedRootItem) => void;
}) {
  const [open, setOpen] = useState(false);
  const { repositories, losing } = waiting.waiting;
  const tone = losing > 0 ? 'bad' : 'warn';
  return (
    <li className="flex gap-s3 border-t border-line pt-s3 first:border-t-0 first:pt-0" data-needs-you-item={tone} data-repositories="">
      <span className="flex h-lh shrink-0 items-center t-body"><HealthDot tone={tone} label={TONE_LABEL[tone]} /></span>
      <div className="flex min-w-0 flex-1 flex-col gap-s1">
        <p className="t-body font-medium text-ink">{repositoriesTitle(waiting)}</p>
        <p className="t-small text-muted">{losingWords(losing, repositories)}Connect each to a project, or dismiss the ones Myco shouldn’t ask about.</p>
        <div><Button size="sm" onClick={() => setOpen(true)}>Review</Button></div>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title={repositoriesTitle(waiting)} description="Connect each to a project, or dismiss it. A folder you never want asked about covers every repository under it.">
          <ul className="flex flex-col gap-s3" aria-label="Repositories not captured yet">
            <WaitingItems waiting={waiting} now={now} admin={admin} onConnect={(picked) => { setOpen(false); onConnect(picked); }} />
          </ul>
          <MoreWaiting rest={rest} shown={waiting.items.length} total={repositories} />
        </DialogContent>
      </Dialog>
    </li>
  );
}

/**
 * Connect a repository: to a project the viewer picks, or to the one Myco finds by its remote, else a new one named
 * after its folder. Its machine joins at the next agent session there.
 */
export function ConnectDialog({ item, projects, onClose, onConnected }: {
  item: UncapturedRootItem | null;
  projects: readonly ConnectTarget[];
  onClose: () => void;
  onConnected: (item: UncapturedRootItem) => void;
}) {
  return (
    <Dialog open={item !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      {item !== null && <ConnectBody key={`${item.machineId}:${item.rootKey}`} item={item} projects={projects} onClose={onClose} onConnected={onConnected} />}
    </Dialog>
  );
}

function ConnectBody({ item, projects, onClose, onConnected }: {
  item: UncapturedRootItem; projects: readonly ConnectTarget[]; onClose: () => void; onConnected: (item: UncapturedRootItem) => void;
}) {
  const connect = useConnectUncaptured();
  const machine = repositoryMachine(item);
  // Where its member may not start a project, Myco has nothing to choose: a project is picked, never one picked for them,
  // for connecting binds its remote there for every clone and worktree.
  const pickOnly = item.reason === 'auto_create_off';
  const mycoChooses = item.remote === null
    ? `A new project named ${item.label}`
    : `The project that holds ${item.remote}, or a new one named ${item.label}`;
  const [choice, setChoice] = useState<string>(pickOnly ? '' : MYCO_CHOOSES);
  const options = [
    ...(pickOnly ? [] : [{ value: MYCO_CHOOSES, label: mycoChooses, short: item.remote === null ? 'A new project' : 'Let Myco choose' }]),
    ...projects.map((p) => ({ value: p.projectId, label: p.name })),
  ];
  const submit = () => {
    if (choice === '') return;
    connect.mutate({ item, projectId: choice === MYCO_CHOOSES ? null : choice }, { onSuccess: () => { onConnected(item); onClose(); } });
  };
  return (
    <DialogContent title={`Connect ${waitingName(item)}`} description={`${machine.charAt(0).toUpperCase()}${machine.slice(1)} starts capturing it at the next agent session there, and sends any work it has been holding back for it.`}>
      <form className="flex flex-col gap-s3" onSubmit={(event) => { event.preventDefault(); submit(); }}>
        <div className="flex flex-col gap-s2">
          <span className="t-body font-medium text-ink">Project</span>
          <Select label="Project" value={choice} onValueChange={setChoice} options={options} placeholder="Choose a project" />
        </div>
        {connect.error !== null && <p role="alert" className="t-small text-bad">{refusalWords(connect.error)}</p>}
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" pending={connect.isPending} disabled={choice === ''}>Connect repository</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
