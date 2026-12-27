import { type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';
import { ActionLink, Button, Card, EmptyState, HealthDot, ReadUnavailable } from '../../design';
import { useSetupProgress } from '../../hooks/use-setup-progress';
import { PEOPLE_PATH, RUNNERS_PATH, SETTINGS_PATH, STORAGE_ADDRESS } from '../../routes/nav';
import { GITHUB_APP_SETUP_PATH } from '@goondocks/myco-shared/github-app-setup';
import type { SetupAnswer, SetupStepId } from './wire';

const SETUP_COMMAND = 'myco setup';
const STATE_LABELS = { unchecked: 'Unchecked', done: 'Done', next: 'Next', later: 'Later' };
/** What is stored, once a Project is connected; Repositories checks what GitHub allows now. */
const connectedTitle = (connected: number): string => connected === 0 ? 'Let Myco read your repositories'
  : connected === 1 ? '1 Project is connected to its repository' : `${connected} Projects are connected to their repositories`;
type Item = { id: string; title: string; done: boolean; nextAction?: ReactNode; to?: string; link?: string; warn?: boolean };

type Incomplete = Extract<SetupAnswer, { complete: false }>;

/**
 * Get started holds only the steps done once for a new Deployment or member, in the order and with the state the server
 * sends. A need that can come back (a Project's repository, a failing run, an expiring key) is raised where it is
 * handled, under Needs you and on its own page, never here: once the server records completion, Get started is gone.
 */
function setupItems(answer: Incomplete): Item[] {
  const origin = window.location.origin;
  const words: Record<SetupStepId, Omit<Item, 'id' | 'done'>> = {
    owner: { title: answer.viewerIsOwner ? 'You’re the owner' : 'Owner linked',
      nextAction: <>On the computer that created your Myco, run <code>myco server setup-owner --target cloudflare</code>, or <code>myco server setup-owner --target local</code> if Myco runs on that computer.</> },
    'sign-in': { title: 'Sign-in working',
      nextAction: <>Sign in to this dashboard with your connected GitHub account.</> },
    machine: { title: 'Sign a machine in',
      nextAction: <>On your computer, run <code>{`${SETUP_COMMAND} --join ${origin}`}</code>.</>, to: PEOPLE_PATH, link: 'Add a machine' },
    project: { title: 'Connect a project',
      nextAction: <>Start your agent in a repository on a signed-in machine; it joins on its own, or run <code>myco member join</code>.</>,
      to: '/projects', link: 'Projects' },
    'repository-access': { title: connectedTitle(answer.repositoriesConnected ?? 0),
      nextAction: <>Install this server’s GitHub App on the account that owns your repositories. Projects an admin has joined then connect by themselves; the others are listed under Repositories for you to connect.</>,
      to: GITHUB_APP_SETUP_PATH, link: 'Repositories' },
    capture: { title: 'Capture a live session',
      nextAction: <>Start a session in your agent in that repository. Imported history doesn’t count here.</>, to: '/sessions', link: 'Sessions' },
    runner: answer.runnerInContact === true && answer.steps.some(step => step.id === 'runner' && !step.done) ? { title: 'Finish setting up your runner',
      nextAction: <>A machine is connected to do Myco’s work, but no agent on it can take a job yet. The runner’s page says what is missing.</>,
      to: RUNNERS_PATH, link: 'Runners', warn: answer.queuedWithoutRunner } : { title: 'Add a runner',
      nextAction: <>On an always-on machine, run <code>{`${SETUP_COMMAND} --runner ${origin}`}</code>.</>,
      to: RUNNERS_PATH, link: 'Runners', warn: answer.queuedWithoutRunner },
    work: { title: 'See Myco’s work in the last 31 days',
      nextAction: <>Myco’s work starts a few minutes after a live session, with a ready runner and <strong>Work without being asked</strong> turned on under Settings › Agents.</>, to: SETTINGS_PATH, link: 'Agents' },
    'storage-plan': { title: 'Say which Cloudflare plan you’re on',
      nextAction: <>The plan sets how large this server’s database may grow, and Cloudflare doesn’t tell Myco which one it is.</>, to: STORAGE_ADDRESS, link: 'Storage' },
    'project-capture': { title: 'Connect a project and capture a session',
      nextAction: <>Start a session in your agent in that repository. It connects the project and captures the session.</>, to: '/sessions', link: 'Sessions' },
  };
  return answer.steps.map(step => ({ ...words[step.id], id: step.id, done: step.done }));
}

/** One observed checklist, shared by Today and the Projects empty state. */
export function GetStarted({ emptyState = false }: { emptyState?: boolean }) {
  const progress = useSetupProgress();
  const { admin } = progress;
  const location = useLocation();
  const answer = progress.data;
  // Get started is offered again only once a read says steps remain: a finished setup offers nothing.
  if (progress.hidden || answer?.complete) return emptyState
    ? <EmptyState title={admin ? 'No projects yet.' : 'You are not in a project yet. An admin adds you to one.'} action={progress.hidden && answer?.complete === false
      ? <Button size="sm" variant="ghost" onClick={progress.show}>Show Get started</Button> : undefined} />
    : null;
  // Nothing renders until the first read has answered or failed: a finished Deployment never sees it flash.
  if (answer === undefined) return progress.errorUpdateCount === 0 ? null : (
    <Card className="flex flex-col gap-s3" data-get-started="">
      <h2 className="t-h2 text-ink">Get started</h2>
      <ReadUnavailable label="how far setup has got" onRetry={() => void progress.refetch()} />
    </Card>
  );
  const items = setupItems(answer);
  const next = items.find(item => !item.done)?.id;
  // A later failed read leaves every step unchecked rather than showing old ticks.
  const unchecked = progress.error !== null;
  const rows = items.map(item => {
    const state = unchecked ? 'unchecked' : item.done ? 'done' : item.id === next ? 'next' : 'later';
    return { ...item, to: item.to === location.pathname ? undefined : item.to, state, stateLabel: STATE_LABELS[state] };
  });
  return (
    <Card className="flex flex-col gap-s3" data-get-started="">
      <div className="flex flex-wrap items-baseline justify-between gap-s2">
        <h2 className="t-h2 text-ink">Get started</h2>
        <Button size="sm" variant="ghost" onClick={progress.dismiss}>Hide for a week</Button>
      </div>
      {unchecked && <p className="t-small text-muted" role="alert">
        Couldn’t check just now.
        <Button size="sm" variant="ghost" onClick={() => void progress.refetch()}>Retry</Button>
      </p>}
      <ol aria-label="Get started checklist" className="flex flex-col gap-s3">
        {rows.map(item => <li key={item.id} className="flex flex-col gap-s1" data-setup-item={item.id} data-state={item.state}>
            <div className="flex items-center gap-s2 t-small text-ink">
              <HealthDot tone={item.done ? 'ok' : item.warn || item.state === 'next' ? 'warn' : 'faint'} className={item.done ? 'ring-2 ring-ok-bg rounded-pill' : undefined} label={item.stateLabel} />
              <span className="font-medium">{item.title}</span><span className="ml-auto t-caption text-muted">{item.stateLabel}</span>
            </div>
            {!item.done && <div className="t-small text-muted">{item.nextAction}
              {item.to && <span className="ml-s2"><ActionLink to={item.to}>{item.link}</ActionLink></span>}
            </div>}
          </li>)}
      </ol>
      {!admin && <p className="t-small text-muted">Myco’s work runs on machines an admin chooses.
        {!unchecked && answer.queuedWithoutRunner && <> Work is waiting for an admin to add a runner.</>}</p>}
    </Card>
  );
}
