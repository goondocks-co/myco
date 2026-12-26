import { MYCO_TOKENS } from '@goondocks/myco-shared/secret-shapes';
import { LINK_REFUSALS, OWNER_UNCLAIMED } from '@goondocks/myco-shared/setup-guidance';
import { useEffect, useState, type ReactNode } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { INVITE_CONTROLS } from '@goondocks/myco-shared/member-protocol';
import { Button, buttonVariants, Card } from '../design';
import { useIdentityMutation, useMe } from '../hooks/use-me';
import { ApiError, postJson, SignedOutError, isServerUpdating, NOT_SAVED } from '../lib/api';
import { memberLabel } from '../lib/member-name';
import { clearPendingLink, holdPendingLink, readPendingLink } from '../lib/pending-link';
import { PROJECTS_PATH } from '../routes/nav';

type Member = { id: string; label: string | null };
type Preview = { preview: { member: Member } };
type Linked = { linked: true; member: Member };

/** Reads the key from the URL fragment once, holds it for this tab, and clears it from the address bar. */
function takeKeyFromFragment(): string | null {
  const fragment = window.location.hash.startsWith('#') ? window.location.hash.slice(1) : '';
  if (fragment.length > 0) {
    window.history.replaceState(null, '', window.location.pathname);
    if (!MYCO_TOKENS.link.pattern.test(fragment)) {
      clearPendingLink();
      return null;
    }
    holdPendingLink(fragment);
    return fragment;
  }
  const pending = readPendingLink();
  return pending && MYCO_TOKENS.link.pattern.test(pending) ? pending : null;
}

/** The member a link names, by their name after `lead`; one whose label is only their id reads as the member the link names. */
function MemberWords({ member, lead = '' }: { member: Member; lead?: string }) {
  const name = memberLabel(member);
  return name === null ? <>the member this link names</> : <>{lead}<strong className="font-semibold">{name}</strong></>;
}

/** `/link`: connect the signed-in GitHub account to the member the key names. Lives outside the member gate: its visitor is not a member yet. */
export function LinkPage() {
  const [key] = useState<string | null>(takeKeyFromFragment);
  // A new link opened in this tab changes only the fragment: take its key and start over with it.
  useEffect(() => {
    const onNewLink = () => { if (window.location.hash.length > 1) { takeKeyFromFragment(); window.location.reload(); } };
    window.addEventListener('hashchange', onNewLink);
    return () => window.removeEventListener('hashchange', onNewLink);
  }, []);
  const me = useMe();
  const link = useIdentityMutation({ mutationFn: (key: string) => postJson<Linked>('/auth/link', { key, confirm: true }) });
  const [preview, setPreview] = useState<Member | null>(null);
  const [outcome, setOutcome] = useState<{ kind: 'linked'; member: Member } | { kind: 'refused'; text: string } | null>(null);
  const [pending, setPending] = useState(false);
  const signedIn = me.data !== undefined;
  const signedOut = me.error instanceof SignedOutError;

  useEffect(() => {
    if (!signedIn || key === null || preview !== null || outcome !== null) return;
    postJson<Preview>('/auth/link', { key })
      .then((r) => setPreview(r.preview.member))
      .catch((err: unknown) => {
        clearPendingLink();
        setOutcome({ kind: 'refused', text: refusalText(err) });
      });
  }, [signedIn, key, preview, outcome]);

  const confirm = async () => {
    if (key === null) return;
    setPending(true);
    try {
      const r = await link.mutateAsync(key);
      setOutcome({ kind: 'linked', member: r.member });
    } catch (err: unknown) {
      setOutcome({ kind: 'refused', text: refusalText(err) });
    } finally {
      setPending(false);
      clearPendingLink();
    }
  };

  let body: ReactNode = null;
  if (key === null) {
    body = (
      <>
        <p className="t-body text-muted">There is no link to complete here.</p>
        <p className="t-body text-muted">{me.data?.membership?.state === 'unclaimed' ? OWNER_UNCLAIMED : <>Ask an admin of this server for a link from the {INVITE_CONTROLS.page} page.</>}</p>
      </>
    );
  } else if (outcome?.kind === 'linked') {
    body = (
      <>
        <p className="t-body text-ink">Connected to <MemberWords member={outcome.member} />.</p>
        {me.error || me.data?.member === null ? <div role="alert" className="flex flex-col items-center gap-s2">
          <p className="t-small text-bad">Your account is connected, but your sign-in could not be refreshed.</p>
          <Button pending={me.isFetching} onClick={() => void me.refetch()}>Retry</Button>
        </div> : <RouterLink to={PROJECTS_PATH} className={buttonVariants({ variant: 'primary', className: 'self-center' })}>Open Projects</RouterLink>}
      </>
    );
  } else if (outcome?.kind === 'refused') {
    body = <p role="alert" className="t-body text-bad">{outcome.text}</p>;
  } else if (signedOut) {
    body = (
      <>
        <p className="t-body text-muted">Sign in with the GitHub account you want to connect; you will come back here.</p>
        <a href="/auth/login" className={buttonVariants({ variant: 'primary', className: 'self-center' })}>Sign in with GitHub</a>
      </>
    );
  } else if (me.isPending) {
    body = <p role="status" className="t-body text-muted">Checking your sign-in…</p>;
  } else if (me.error) {
    body = <p role="alert" className="t-body text-bad">{'Could not check your sign-in. Reload this page to try again.'}</p>;
  } else if (preview === null) {
    body = <p role="status" className="t-body text-muted">Checking the link…</p>;
  } else {
    body = (
      <>
        <p className="t-body text-ink">
          Connect <strong className="font-semibold">@{me.data?.login || me.data?.sub}</strong> to <MemberWords member={preview} lead="the member " />?
        </p>
        <p className="t-small text-muted">Only continue if this link is meant for you: one you asked the Myco CLI for yourself, or one an admin of this server sent you. The account is fixed once connected.</p>
        <Button variant="primary" className="self-center" pending={pending} onClick={() => void confirm()}>Connect this account</Button>
      </>
    );
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-bg p-gutter">
      <Card className="flex w-full max-w-measure flex-col gap-s4 p-s6 text-center">
        <h1 className="t-display text-ink">Connect your GitHub account</h1>
        {body}
      </Card>
    </main>
  );
}

function refusalText(err: unknown): string {
  if (err instanceof ApiError) {
    const code = (err.body as { error?: unknown } | null)?.error;
    if (typeof code === 'string' && LINK_REFUSALS[code]) return LINK_REFUSALS[code];
    if (isServerUpdating(err)) return NOT_SAVED;
    return `The server refused (${err.status}). Ask whoever gave you the link for a fresh one, then open it.`;
  }
  return 'Could not reach the server. Reload this page to try again.';
}
