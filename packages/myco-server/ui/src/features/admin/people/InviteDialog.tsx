import { useState } from 'react';
import { INVITE_CONTROLS } from '@goondocks/myco-shared/member-protocol';
import { projectMemberRefusal } from '@goondocks/myco-shared/vocabulary';
import { Button, CommandBlock, Dialog, DialogCancel, DialogContent, DialogFooter, Input, ReadState, Select } from '../../../design';
import { refusalText, useAccessActions } from '../../../hooks/use-access';
import { useProjects } from '../../../hooks/use-projects';
import { ApiError, isArchived } from '../../../lib/api';
import { dateTimeWords } from '@goondocks/myco-shared/time-words';
import { nameProblem } from './rename';
import { DEFAULT_VALIDITY, joinLink, loginCommand, VALIDITY_OPTIONS } from './words';

/** What the dialog makes: an invitation for a new member, or a machine for a member already here. */
export type InviteKind = 'invite' | 'machine';

export interface InviteTarget {
  kind: InviteKind;
  /** For a machine: the member picked when the dialog opens. */
  memberId?: string;
  /** For a new member: the project picked when the dialog opens. */
  projectId?: string;
}

export interface InviteDialogProps {
  /** What the dialog is open for, or null while it is closed. */
  target: InviteTarget | null;
  onClose: () => void;
  /** The people a machine can be added for, by name. */
  people: ReadonlyArray<{ id: string; name: string }>;
}

/** Each kind's words, before the link is made and once it is: what the admin sends, and what happens with it, in order. */
const WORDS: Record<InviteKind, { title: string; description: string; ready: string; caption: string; create: string }> = {
  invite: {
    title: INVITE_CONTROLS.invite,
    description: 'You make a one-time link and send it to your teammate. On the machine where they use their coding agents, they run myco login with it. It shows them what their computer will share and asks before they join.',
    ready: 'Send this link to your teammate. Opening it shows them how to install Myco and the command below, which they run on the machine where they use their coding agents. Once they accept what it shares, that machine joins this server and they become a member.',
    caption: 'They run, on that machine:',
    create: 'Create invitation link',
  },
  machine: {
    title: INVITE_CONTROLS.button,
    description: 'You make a one-time link for someone already here. On the machine to add, they run myco login with it, and that machine signs in as theirs. It also brings back a machine whose sign-in ended.',
    ready: 'Run this on the machine to add, or send it to the person it’s for. The machine signs in as theirs.',
    caption: 'On the machine to add, run:',
    create: 'Create link',
  },
};

/** Said where a picked project stopped taking people while the dialog was open. */
const PROJECT_GONE = 'A project you picked was archived or removed, so no link was made. Pick the projects again.';
/** Said where an invitation names no project. */
const NO_PROJECT = 'With no project picked, they see none until you add them to one.';

/**
 * Invite a teammate, or add a machine for a member: pick how long the link
 * works (and which projects they join or, for a machine, whose it is), then the exact command to run with
 * it. The key is shown this once and kept only in the dialog's own state.
 */
export function InviteDialog({ target, onClose, people }: InviteDialogProps) {
  return (
    <Dialog open={target !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      {target !== null && <InviteBody key={`${target.kind}:${target.memberId ?? target.projectId ?? ''}`} target={target} people={people} onClose={onClose} />}
    </Dialog>
  );
}

function InviteBody({ target, people, onClose }: { target: InviteTarget; people: InviteDialogProps['people']; onClose: () => void }) {
  const mint = useAccessActions().mintInvitation;
  const [validity, setValidity] = useState<string>(DEFAULT_VALIDITY);
  const [memberId, setMemberId] = useState<string>(target.memberId ?? people[0]?.id ?? '');
  const [name, setName] = useState('');
  const [picked, setPicked] = useState<readonly string[]>(target.projectId === undefined ? [] : [target.projectId]);
  const projects = useProjects();
  const active = (projects.data?.projects ?? []).filter((project) => !isArchived(project));
  /** The picked projects still offered: one archived or removed since is neither sent nor named. */
  const chosen = active.filter((project) => picked.includes(project.projectId));
  const unread = picked.length > 0 && projects.data === undefined;
  const [minted, setMinted] = useState<{ key: string; expiresAt: number; projects: readonly string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const words = WORDS[target.kind];
  const forMember = target.kind === 'machine';
  const badName = name.trim() === '' ? null : nameProblem(name);

  const create = () => {
    setError(null);
    const ttlMinutes = Number(validity);
    mint.mutate(forMember ? { memberId, ttlMinutes } : { ttlMinutes, ...(name.trim() === '' ? {} : { name: name.trim() }), ...(chosen.length === 0 ? {} : { projects: chosen.map((project) => project.projectId) }) }, {
      onSuccess: (answer) => setMinted({ key: answer.key, expiresAt: answer.expiresAt, projects: chosen.map((project) => project.name) }),
      onError: (err) => {
        const gone = err instanceof ApiError && err.code === projectMemberRefusal.key.project_archived;
        if (gone) void projects.refetch();
        setError(gone ? PROJECT_GONE : refusalText(err));
      },
    });
  };

  if (minted !== null) {
    return (
      <DialogContent title={target.kind === 'invite' ? 'Invitation ready' : 'Link ready'} description={words.ready}>
        {target.kind === 'invite' && <CommandBlock caption="The link to send:" command={joinLink(minted.key)} />}
        <CommandBlock caption={words.caption} command={loginCommand(minted.key)} />
        <p className="t-small text-muted" data-invite-note="">
          It works once, until {dateTimeWords(minted.expiresAt)}, and is shown only now. Anyone holding it can join, so send it only to them.
          {target.kind === 'invite' && ' Once they’ve joined, choose Connect GitHub on their row so they can sign in to this page too.'}
        </p>
        {!forMember && <p className="t-small text-ink-2 break-words" data-invite-projects="">{minted.projects.length === 0 ? NO_PROJECT : `When they join, they see ${minted.projects.join(', ')}.`}</p>}
        <DialogFooter>
          <Button variant="primary" onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    );
  }

  return (
    <DialogContent title={words.title} description={words.description}>
      <form className="flex flex-col gap-s4" onSubmit={(event) => { event.preventDefault(); if (!mint.isPending && badName === null && !unread) create(); }}>
        {!forMember && (
          <label className="flex flex-col gap-s2">
            <span className="t-small font-medium text-ink-2">Their name</span>
            <Input autoFocus value={name} aria-invalid={badName !== null} onChange={(event) => setName(event.target.value)} />
            <span className="t-small text-muted">Everyone on this server sees it. Without one, they are “A teammate” until their GitHub account is connected.</span>
            {badName !== null && <span role="alert" className="t-small text-bad">{badName}</span>}
          </label>
        )}
        {!forMember && (
          <fieldset className="flex flex-col gap-s2">
            <legend className="mb-s2 t-small font-medium text-ink-2">Projects they join</legend>
            <ReadState data={projects.data} pending={projects.isPending} error={projects.error} onRetry={() => void projects.refetch()} label="the projects">
              {() => active.length === 0 ? null : (
                <div className="flex max-h-[180px] flex-col gap-s2 overflow-y-auto rounded-control border border-line p-s3">
                  {active.map(({ projectId, name: called }) => (
                    <label key={projectId} className="flex min-h-tap shrink-0 items-center gap-s2 t-small text-ink">
                      <Input type="checkbox" className="size-s4 shrink-0 px-0" checked={picked.includes(projectId)}
                        onChange={(event) => setPicked(event.target.checked ? [...picked, projectId] : picked.filter((id) => id !== projectId))} />
                      <span className="min-w-0 break-words">{called}</span>
                    </label>
                  ))}
                </div>
              )}
            </ReadState>
            {!unread && chosen.length === 0 && <span className="t-small text-muted" role="status">{NO_PROJECT}</span>}
          </fieldset>
        )}
        {forMember && (
          <div className="flex flex-col gap-s2">
            <span className="t-small font-medium text-ink-2" aria-hidden>{INVITE_CONTROLS.field}</span>
            <Select
              label={INVITE_CONTROLS.field}
              value={memberId}
              onValueChange={setMemberId}
              options={people.map((person) => ({ value: person.id, label: person.name }))}
            />
          </div>
        )}
        <div className="flex flex-col gap-s2">
          <span className="t-small font-medium text-ink-2" aria-hidden>The link works</span>
          <Select label="How long the link works" value={validity} onValueChange={setValidity} options={VALIDITY_OPTIONS} />
        </div>
        {error !== null && <p role="alert" className="t-small text-bad">{error}</p>}
        <DialogFooter busy={mint.isPending}>
          <DialogCancel />
          <Button type="submit" variant="primary" pending={mint.isPending} disabled={badName !== null || (!forMember && unread) || (forMember && memberId === '')}>{words.create}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  );
}
