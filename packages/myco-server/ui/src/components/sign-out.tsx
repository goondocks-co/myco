import { useState } from 'react';
import { Button, Card } from '../design';
import { signOut } from '../lib/session';

/** Signing out, and the notice that says it failed, for the page to show above its content. */
export function useSignOut() {
  const [state, setState] = useState<{ failed: boolean; pending: boolean }>({ failed: false, pending: false });
  const start = () => {
    setState(({ failed }) => ({ failed, pending: true }));
    signOut().then(() => setState({ failed: false, pending: false }), () => setState({ failed: true, pending: false }));
  };
  return { signOut: start, notice: state.failed ? <SignOutFailed pending={state.pending} onRetry={start} /> : null };
}

function SignOutFailed({ pending, onRetry }: { pending: boolean; onRetry: () => void }) {
  return (
    <Card role="alert" className="mb-s6 flex flex-wrap items-center justify-between gap-s3" data-sign-out-failed="">
      <p className="t-body text-ink">Signing out didn’t work, so you’re still signed in.</p>
      <Button size="sm" pending={pending} onClick={onRetry}>Try signing out again</Button>
    </Card>
  );
}
