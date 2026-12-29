import { useEffect, useState } from 'react';
import { ENROLLMENT_KEY_PATTERN, JOIN_PATH } from '@goondocks/myco-shared/member-protocol';
import { INVITATION_PATH, invitationAnswer, invitedProjectsWords, type InvitationOffer, type InvitationRefused } from '@goondocks/myco-shared/sharing';
import { INSTALL_COMMANDS } from '@goondocks/myco-shared/setup-guidance';
import { loginCommand } from '../features/admin/people/words';
import { SharingText } from '../features/admin/people/SharingText';
import { CommandBlock, Link, LoadingState } from '../design';
import { postJson } from '../lib/api';

/** The invitation key a join link carries in its fragment, which a browser never sends to the server. */
function keyFromFragment(): string {
  return window.location.hash.startsWith('#') ? window.location.hash.slice(1).trim() : '';
}

type Read = { state: 'reading' } | { state: 'unread' } | { state: 'read'; answer: InvitationOffer | InvitationRefused };

/** What the invitation offers, asked once with its key in the body and spending nothing. */
function useInvitation(key: string | null): Read {
  const [read, setRead] = useState<Read>({ state: 'reading' });
  useEffect(() => {
    if (key === null) return;
    let current = true;
    void postJson<unknown>(INVITATION_PATH, { key }).then(invitationAnswer, () => null).then((answer) => {
      if (current) setRead(answer === null ? { state: 'unread' } : { state: 'read', answer });
    });
    return () => { current = false; };
  }, [key]);
  return read;
}

const UNREAD = 'This page couldn’t read the invitation just now. The commands below still work: the last one shows what you would share and asks before you join.';

/** What the invitation is for, and what joining with it shares. */
function Offered({ read }: { read: Read }) {
  if (read.state === 'reading') return <LoadingState label="Reading the invitation" count={2} />;
  if (read.state === 'unread') return <p role="alert" className="t-small text-ink-2">{UNREAD}</p>;
  const { answer } = read;
  if (!answer.open) return null;
  if (answer.for === 'machine') return <p className="t-body text-ink-2">It adds a machine for someone who is already a member here.</p>;
  return (
    <>
      <p className="t-body text-ink break-words" data-invited-projects="">{invitedProjectsWords(answer)}</p>
      <section aria-labelledby="sharing-title" className="flex flex-col gap-s4 rounded-card border border-line bg-surface-1 p-s5">
        <h2 id="sharing-title" className="t-h3 text-ink">What you share by joining</h2>
        <SharingText text={answer.text} terms={answer.terms} />
        <p className="t-small text-muted">You are asked to accept this when you run the last command below. Nothing is sent before you do.</p>
      </section>
    </>
  );
}

/**
 * `/join#<key>`: where an invitation link opens in a browser. The invitation
 * is redeemed by `myco login` on the machine joining, not here, so the page
 * says what joining shares and hands over the exact commands, installing Myco first: whoever is new has none yet. It
 * needs no sign-in, and the key leaves the fragment only in the body of the one request that reads the invitation.
 */
export function Join() {
  const [key] = useState(keyFromFragment);
  const valid = ENROLLMENT_KEY_PATTERN.test(key);
  const read = useInvitation(valid ? key : null);
  const refused = read.state === 'read' && !read.answer.open ? read.answer : null;
  return (
    <div className="min-h-screen bg-bg text-ink">
      <main className="mx-auto flex w-full max-w-narrow flex-col gap-s6 p-gutter pt-s12">
        <span aria-hidden className="grid size-s10 place-items-center rounded-control bg-primary-bg t-body font-semibold text-primary">M</span>
        <div className="flex flex-col gap-s2">
          <h1 className="t-display text-ink">Connect a machine to Myco</h1>
          <p className="t-body text-ink-2">
            This link is an invitation to the Myco at <span className="font-medium text-ink">{window.location.origin.replace(/^[a-z]+:\/\//, '')}</span>. It connects a
            machine, where your agents run, not this browser.
          </p>
        </div>
        {!valid ? (
          <div role="alert" className="flex flex-col gap-s2 rounded-card border border-line bg-surface-1 p-s5">
            <h2 className="t-h3 text-ink">{key === '' ? 'This link carries no invitation' : 'This link carries no valid invitation'}</h2>
            <p className="t-small text-muted">
              An invitation link ends in <code className="t-mono text-ink-2">{JOIN_PATH}#</code> and a key. Ask whoever sent it for the whole link.
            </p>
          </div>
        ) : refused !== null ? (
          <div role="alert" className="flex flex-col gap-s2 rounded-card border border-line bg-surface-1 p-s5">
            <h2 className="t-h3 text-ink">This invitation can’t be used</h2>
            <p className="t-small text-muted">{refused.reason.charAt(0).toUpperCase() + refused.reason.slice(1)}.</p>
          </div>
        ) : (
          <>
            <Offered read={read} />
            <section className="flex flex-col gap-s4">
              <h2 className="t-h3 text-ink">1. Install Myco</h2>
              <p className="t-small text-muted">On the computer where your coding agents run. Skip this if it already has Myco 2.</p>
              <CommandBlock caption="macOS or Linux, in a terminal:" command={INSTALL_COMMANDS.unix} />
              <CommandBlock caption="Windows, in PowerShell:" command={INSTALL_COMMANDS.windows} />
            </section>
            <section className="flex flex-col gap-s4">
              <h2 className="t-h3 text-ink">2. Connect it</h2>
              <CommandBlock caption="On the same computer, in a new terminal, run:" command={loginCommand(key)} />
            </section>
            <ul className="flex list-disc flex-col gap-s2 pl-s5 t-small text-muted">
              <li>The link works once and then expires. If it is refused, ask whoever sent it for a fresh one.</li>
              <li>Keep the link private until it is used: whoever holds it can join.</li>
            </ul>
          </>
        )}
        <p className="t-small text-muted">
          Already connected? <Link to="/">Open the dashboard</Link>
        </p>
      </main>
    </div>
  );
}
