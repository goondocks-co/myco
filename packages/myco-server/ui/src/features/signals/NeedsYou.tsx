import { useState, type ReactNode } from 'react';
import { Button, Card, Disclosure, HealthDot, errorWords, Skeleton, ReadState } from '../../design';
import { ConnectDialog, connectedWords, RepositoryGroup, RepositoryItem, repositoriesTitle, type ConnectTarget, type RestOfWaiting } from '../today/Repositories';
import type { AgentsList } from '@goondocks/myco-shared/agents-list';
import { takenOverLogin } from '../admin/agents/words';
import { SIGNAL_CHECKS, type Signal, type SignalsAnswer, type SignalTone } from '@goondocks/myco-shared/signals';
import type { UncapturedGroup, UncapturedList, UncapturedRootItem } from '../today/wire';
import { listed, repositoryWords } from '../today/words';
import { Decide, underWay } from './Decide';
import { signalWords, type NeedsYouWords } from './words';

const TONE_LABEL = { info: 'Worth knowing', warn: 'Needs attention', bad: 'Failing' } as const;

/** One signal: a dot, the problem in one line, the detail in one more, and what the viewer can do about it. */
export function NeedsYouItem({ item, words, now }: { item: Signal; words: NeedsYouWords; now: number }) {
  return (
    <li className="flex gap-s3 border-t border-line pt-s3 first:border-t-0 first:pt-0" data-needs-you-item={item.tone}>
      <span className="flex h-lh shrink-0 items-center t-body"><HealthDot tone={item.tone === 'info' ? 'faint' : item.tone} label={TONE_LABEL[item.tone]} /></span>
      <div className="flex min-w-0 flex-col gap-s1">
        <p className="t-body font-medium text-ink">{words.title}</p>
        {words.detail !== '' && <p className="t-small text-muted">{words.detail}</p>}
        <Decide item={item} step={words.action} setting={words.setting} now={now} />
      </div>
    </li>
  );
}

/** The repositories a viewer's own machines are not capturing yet and that need them. */
export interface RepositoriesRead {
  items: UncapturedRootItem[] | undefined;
  groups: UncapturedGroup[] | undefined;
  waiting: UncapturedList['waiting'] | undefined;
  pending: boolean;
  error: unknown;
  rest: RestOfWaiting;
}

export interface NeedsYouProps {
  /** The list's heading; "Needs you" where none is given. */
  title?: string;
  /** Whether the viewer is asked about the server's own health: an admin is, any other member is not. */
  admin: boolean;
  answer: SignalsAnswer | undefined;
  pending: boolean;
  error: unknown;
  onRetry: () => void;
  repositories: RepositoriesRead;
  /** Who does Myco's work, read only while an item says it moved, for what the login is. */
  agents: AgentsList | undefined;
  /** The projects a repository can be connected to. */
  projects: readonly ConnectTarget[];
  now: number;
  projectName: (projectId: string) => string | null;
}

interface Row {
  key: string;
  tone: SignalTone;
  title: string;
  render: (connect: (item: UncapturedRootItem) => void) => ReactNode;
}

/** The signals a person has a step to take for; the server says which. */
export const needsPerson = (answer: SignalsAnswer | undefined): Signal[] => (answer?.items ?? []).filter((item) => item.standing === 'needs_person');

/**
 * How many things need the viewer: each signal with a step for them, and the repositories their machines are not
 * capturing as one. The Needs you list and the count beside Health in the nav both say this number.
 */
export const needsYouCount = (answer: SignalsAnswer | undefined, repositories: readonly UncapturedRootItem[] | undefined): number =>
  needsPerson(answer).length + ((repositories?.length ?? 0) > 0 ? 1 : 0);

/** The signals shown in the list: the ones with a step for a person, and those whose repair a person approved and Myco is doing. */
export const listedSignals = (answer: SignalsAnswer | undefined): Signal[] => (answer?.items ?? []).filter((item) => item.standing === 'needs_person' || underWay(item));

function rowsOf({ admin, answer, repositories, agents, now, projectName }: NeedsYouProps): Row[] {
  const signals = listedSignals(answer).map((item): Row => {
    const words = signalWords(item, now, projectName, (moved) => takenOverLogin(agents, moved));
    // An item keeps its row, and what was done on it, when another leaves the list.
    const key = `${item.kind}:${item.key}`;
    return { key, tone: item.tone, title: words.title, render: () => <NeedsYouItem key={key} item={item} words={words} now={now} /> };
  });
  return [...signals, ...waitingRows({ items: repositories.items ?? [], groups: repositories.groups ?? [], remoteless: [], waiting: repositories.waiting ?? { repositories: 0, losing: 0 } }, repositories.rest, now, admin)];
}

/** One repository is its own line; more are one line that opens to each, so a machine with many never floods the list. */
function waitingRows(waiting: UncapturedList, rest: RestOfWaiting, now: number, admin: boolean): Row[] {
  const tone = waiting.waiting.losing > 0 ? 'bad' : 'warn';
  const [alone, ...others] = waiting.items;
  if (alone === undefined) return [];
  if (others.length === 0 && !rest.hasMore) {
    return [{ key: 'repository', tone, title: repositoryWords(alone, now).title, render: (connect) => <RepositoryItem key="repository" item={alone} now={now} admin={admin} onConnect={connect} /> }];
  }
  return [{ key: 'repositories', tone, title: repositoriesTitle(waiting), render: (connect) => <RepositoryGroup key="repositories" waiting={waiting} rest={rest} now={now} admin={admin} onConnect={connect} /> }];
}

/** What could not be read, and what is still being read, in quiet lines, so a short list is never taken for all clear. */
function Unchecked({ props }: { props: NeedsYouProps }) {
  const names = [...new Set((props.answer?.unavailable ?? []).map(({ kind }) => SIGNAL_CHECKS[kind] ?? 'something newer than this page'))];
  if (props.repositories.error) names.push('repositories');
  const checking = [...(props.admin && props.pending ? ['the server’s own checks'] : []), ...(props.repositories.pending ? ['repositories'] : [])];
  return <>
    {names.length > 0 && <p className="t-small text-muted">Couldn’t check {listed(names)} just now.</p>}
    {checking.length > 0 && <p role="status" className="t-small text-muted">Still checking {listed(checking)}…</p>}
  </>;
}

function Failed({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const words = errorWords(error);
  return (
    <div role="alert" className="flex flex-wrap items-center gap-s2 t-small text-muted">
      <span>Couldn’t check what needs you: {words.title.replace(/\.$/, '').toLowerCase()}.</span>
      {words.retry && <Button size="sm" variant="ghost" onClick={onRetry}>Retry</Button>}
    </div>
  );
}

/** Connecting a repository from "Needs you": the one being connected, and what the viewer is told once it is. */
function useConnecting() {
  const [target, setTarget] = useState<UncapturedRootItem | null>(null);
  const [done, setDone] = useState<string | null>(null);
  return {
    target,
    done,
    open: (item: UncapturedRootItem) => { setDone(null); setTarget(item); },
    close: () => setTarget(null),
    connected: (item: UncapturedRootItem) => setDone(connectedWords(item)),
  };
}

function Connected({ words }: { words: string | null }) {
  if (words === null) return null;
  return (
    <p role="status" className="flex items-center gap-s2 t-small text-muted" data-connected="">
      <HealthDot tone="ok" label="Connected" />
      <span>{words}</span>
    </p>
  );
}

/**
 * Whether nothing the viewer is shown has been read yet: a member is never asked about the server's own health. Once
 * any read answers, its rows show and the rest are named as still being checked, so the list and the count beside
 * Health always say the same.
 */
const waiting = ({ admin, pending, repositories }: NeedsYouProps): boolean => repositories.pending && (!admin || pending);

/**
 * Whether there is anything to show the viewer at all: an admin always has the panel; a member their repositories, or
 * that they could not be read, so a failed read is never taken for all clear.
 */
function shown(props: NeedsYouProps, rows: readonly Row[], connectedLine: string | null): boolean {
  return props.admin || rows.length > 0 || connectedLine !== null || Boolean(props.repositories.error);
}

/** Failed refreshes retain the last checked facts while naming every unread source. */
function ReadChecks({ props }: { props: NeedsYouProps }) {
  return <>
    {props.admin && Boolean(props.error) && <ReadState data={props.answer} pending={false} error={props.error} onRetry={props.onRetry} label="what needs you">{() => null}</ReadState>}
    {Boolean(props.repositories.error) && <ReadState data={props.repositories.items} pending={false} error={props.repositories.error} onRetry={props.onRetry} label="repositories">{() => null}</ReadState>}
    <Unchecked props={props} />
    {(props.answer?.unavailable.length ?? 0) > 0 && <Button size="sm" variant="ghost" onClick={props.onRetry}>Retry</Button>}
  </>;
}

function EmptyChecks({ props, connected, dialog, phone = false }: { props: NeedsYouProps; connected: string | null; dialog: ReactNode; phone?: boolean }) {
  const reading = (props.admin && props.pending) || props.repositories.pending;
  const incomplete = (props.admin && Boolean(props.error)) || Boolean(props.repositories.error) || (props.answer?.unavailable.length ?? 0) > 0;
  const heading = incomplete ? 'Some checks could not be read' : reading ? 'Still checking' : 'Nothing needs you';
  return <Card data-needs-you="" className={phone ? 'flex flex-col gap-s2 px-s4 py-s3' : 'flex flex-col gap-s2'}>
    <div className="flex items-center gap-s3">
      {phone && <HealthDot tone={incomplete || reading ? 'faint' : 'ok'} label={incomplete ? 'Not every check could be read' : reading ? 'Still checking' : 'All clear'} />}
      <h2 className={phone ? 't-body font-medium text-ink' : 't-h2 text-ink'}>{heading}</h2>
    </div>
    <ReadChecks props={props} />
    <Connected words={connected} />{dialog}
  </Card>;
}

/** "Needs you" on a wide screen: every item, or one line when there is nothing. */
export function NeedsYouPanel(props: NeedsYouProps) {
  const { admin, answer, error, onRetry, projects } = props;
  const connecting = useConnecting();
  if (waiting(props)) {
    if (!admin) return null;
    return (
      <Card role="status" aria-label="Checking what needs you" className="flex flex-col gap-s3" data-needs-you="">
        <Skeleton className="h-s5 w-2/5" />
        <Skeleton className="h-s4 w-4/5" />
      </Card>
    );
  }
  const rows = rowsOf(props);
  if (!shown(props, rows, connecting.done)) return null;
  const dialog = <ConnectDialog item={connecting.target} projects={projects} onClose={connecting.close} onConnected={connecting.connected} />;
  if (admin && answer === undefined && rows.length === 0) {
    return <Card data-needs-you=""><Failed error={error} onRetry={onRetry} /></Card>;
  }
  if (rows.length === 0) return <EmptyChecks props={props} connected={connecting.done} dialog={dialog} />;

  const needed = needsYouCount(answer, props.repositories.items);
  return (
    <Card className="flex flex-col gap-s3" data-needs-you="">
      <div className="flex items-baseline gap-s2">
        <h2 className="t-h2 text-ink">{props.title ?? (needed === 0 ? 'Myco is on it' : 'Needs you')}</h2>
        {needed > 0 && <span className="t-small text-muted">{needed}</span>}
      </div>
      <ReadChecks props={props} />
      <Connected words={connecting.done} />
      <ul className="flex flex-col gap-s3">
        {rows.map((row) => row.render(connecting.open))}
      </ul>
      {dialog}
    </Card>
  );
}

/** "Needs you" on a phone: one line at the top of the page that opens to the items. */
export function NeedsYouSummary(props: NeedsYouProps) {
  const { admin, answer, error, onRetry, projects } = props;
  const connecting = useConnecting();
  if (waiting(props)) return null;
  const rows = rowsOf(props);
  if (!shown(props, rows, connecting.done)) return null;
  const dialog = <ConnectDialog item={connecting.target} projects={projects} onClose={connecting.close} onConnected={connecting.connected} />;
  if (admin && answer === undefined && rows.length === 0) return <Card data-needs-you=""><Failed error={error} onRetry={onRetry} /></Card>;
  if (rows.length === 0) return <EmptyChecks props={props} connected={connecting.done} dialog={dialog} phone />;

  const worst = rows.some((row) => row.tone === 'bad') ? 'bad' : 'warn';
  const first = rows[0]!;
  const needed = needsYouCount(answer, props.repositories.items);
  return (
    <Card className="px-s4 py-s3" data-needs-you="">
      <ReadChecks props={props} />
      <Disclosure
        summary={(
          <span className="flex min-w-0 items-center gap-s3 text-left">
            <HealthDot tone={worst} label={TONE_LABEL[worst]} />
            <span className="flex min-w-0 flex-col">
              <span className="t-body font-medium text-ink">{needed === 0 ? 'Myco is on it' : needed === 1 ? '1 thing needs you' : `${needed} things need you`}</span>
              <span className="t-small font-normal text-muted">{first.title}{rows.length > 1 ? `, and ${rows.length - 1} more` : ''}</span>
            </span>
          </span>
        )}
      >
        <Connected words={connecting.done} />
        <ul className="flex flex-col gap-s3 pt-s2">
          {rows.map((row) => row.render(connecting.open))}
        </ul>
        </Disclosure>
      {dialog}
    </Card>
  );
}
