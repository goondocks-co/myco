import { ACCOUNT_UNLINKED, OWNER_UNCLAIMED } from '@goondocks/myco-shared/setup-guidance';
import { useLocation } from 'react-router-dom';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, buttonVariants, Card, FactRow, FactsPanel, Input } from '../design';
import { useMe } from '../hooks/use-me';
import { deviceRefusal } from '@goondocks/myco-shared/member-protocol';
import { ApiError, postJson, SignedOutError } from '../lib/api';
import { deviceRefusalWords } from '../lib/device-refusal';
import { pendingDeviceCode } from '../lib/pending-device';

interface Preview { subject: 'member' | 'runner'; runnerName?: string; replacingRunnerId?: string | null; nameTaken?: boolean; machineName: string; os: string; ip: string; approverIp: string; ageSeconds: number; alreadyYours?: boolean; scope: string; expiresAt: number }

/** A human approves the machine they requested only after comparing its code and connection details. */
export function Device() {
  const me = useMe();
  const location = useLocation();
  const [code, setCode] = useState(() => {
    const supplied = new URLSearchParams(location.search).get('code')?.trim().toUpperCase();
    return supplied ?? pendingDeviceCode() ?? '';
  });
  const initialPreviewCode = useRef(code);
  useEffect(() => { pendingDeviceCode(null); }, []);
  const [preview, setPreview] = useState<(Preview & { code: string }) | null>(null);
  const revision = useRef(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [finished, setFinished] = useState<'approved' | 'denied' | 'name_taken' | null>(null);
  const check = useCallback(async (checkedCode: string) => {
    initialPreviewCode.current = '';
    const version = ++revision.current;
    setPending(true); setError(null); setPreview(null);
    try {
      const details = await postJson<Preview>('/api/device/preview', { user_code: checkedCode });
      if (version === revision.current) setPreview({ ...details, code: checkedCode });
    }
    catch (e) { pendingDeviceCode(null); if (version === revision.current) setError(deviceRefusalWords(e)); }
    finally { if (version === revision.current) setPending(false); }
  }, []);
  const member = me.data?.member;
  /** Only the owner or an administrator decides a runner's request, approving or denying it. */
  const decidesRunners = member?.role === 'admin' || me.data?.owner === true;
  useEffect(() => {
    if (member && initialPreviewCode.current) void check(initialPreviewCode.current);
  }, [check, member]);
  /** `decline_name` registers nothing, whatever became of the runner that had the name since the code was checked. */
  const decide = async (decision: 'approve' | 'deny' | 'decline_name') => {
    if (preview === null || preview.code !== code) return;
    setPending(true); setError(null);
    try {
      await postJson(`/api/device/${decision !== 'deny' && preview.subject === 'runner' ? 'approve-runner' : decision}`,
        { user_code: preview.code, ...(decision === 'decline_name' ? { decline_name: true } : {}) });
      setFinished(decision === 'approve' ? 'approved' : 'denied');
      pendingDeviceCode(null);
    } catch (e) {
      pendingDeviceCode(null);
      if (e instanceof ApiError && e.code === deviceRefusal.key.runner_name_taken) setFinished('name_taken');
      else setError(deviceRefusalWords(e));
    }
    finally { setPending(false); }
  };
  return <main className="flex min-h-screen items-center justify-center bg-bg p-gutter">
    <Card className="flex w-full max-w-measure flex-col gap-s4 p-s5">
      <h1 className="t-display text-ink">{preview?.subject === 'runner' ? `${preview.replacingRunnerId ? 'Replace registration for' : 'Register a runner named'} ${preview.runnerName ?? ''}` : 'Sign in a machine'}</h1>
      {finished ? <p role="status" className="t-body text-ink">{finished === 'name_taken' ? `Nothing was registered, because another runner had the name ${preview?.runnerName}. Return to your terminal, which says how to go on.` : finished === 'approved'
        ? (preview?.subject === 'runner' ? (preview.replacingRunnerId ? 'Replacement approved. Return to your terminal to finish registering this runner.' : 'Registered. Return to your terminal to finish registering the runner.') : 'Approved. Return to your terminal to finish signing in.')
        : (preview?.subject === 'runner' ? 'Denied. This runner will not be registered.' : 'Denied. This machine will not be signed in.')}</p>
        : me.error instanceof SignedOutError ? <>
          <p className="t-body text-muted">Sign in with your GitHub account to approve your machine.</p>
          <a href="/auth/login" onClick={() => { pendingDeviceCode(code); }} className={buttonVariants({ variant: 'primary' })}>Sign in with GitHub</a>
        </> : me.isPending ? <p role="status">Checking your sign-in…</p>
          : me.error ? <p role="alert">{'This server is not answering. Reload to try again.'}</p>
            : !me.data?.member ? <p role="alert">{me.data?.membership?.state === 'unclaimed' ? OWNER_UNCLAIMED : me.data?.membership?.reason ?? ACCOUNT_UNLINKED}</p>
              : <>
                <form onSubmit={e => { e.preventDefault(); void check(code); }} className="flex flex-col gap-s3">
                  <label className="t-body text-ink" htmlFor="device-code">Code from your terminal</label>
                  <Input id="device-code" value={code} maxLength={9} autoComplete="off"
                    onChange={e => { initialPreviewCode.current = ''; ++revision.current; setCode(e.target.value.toUpperCase()); setPreview(null); setPending(false); }} />
                  <Button type="submit" pending={pending} disabled={!code.trim()}>Check machine</Button>
                </form>
                {preview && preview.code === code && preview.subject === 'runner' && <>
                  <FactsPanel>
                    <FactRow term="Request">{preview.replacingRunnerId ? 'Replace registration for' : 'Register a runner named'} {preview.runnerName}</FactRow>
                    <FactRow term="Machine">{preview.machineName}</FactRow>
                    <FactRow term="Operating system">{preview.os}</FactRow>
                    <FactRow term="Request IP address">{preview.ip}</FactRow>
                    <FactRow term="Your IP address">{preview.approverIp}</FactRow>
                    <FactRow term="Requested">{preview.ageSeconds} seconds ago</FactRow>
                    <FactRow term="Code">{preview.code}</FactRow>
                    <FactRow term="Access">A runner takes Myco’s queued work and runs it on that machine, with the agents and logins under Settings › Agents. It is not a member: it cannot read project memory, capture sessions or administer the server.</FactRow>
                  </FactsPanel>
                  <p className="t-body text-muted">A token or key on that list is handed to this runner with each job that uses it.</p>
                  <p className="t-body text-muted">Runner name, machine name and operating system are reported by the requesting machine.</p>
                  {preview.replacingRunnerId && <p className="t-body text-ink">This replacement keeps the runner’s history and ID. Approval ends its current registration and authority, including any assigned work; that work can retry after its assignment expires.</p>}
                  {preview.ip !== preview.approverIp && <p role="alert" className="t-body text-muted">The request IP differs from yours. Check that this is the machine you are registering, especially over SSH.</p>}
                  {preview.nameTaken && <p role="alert" className="t-body text-ink">Another runner is already named {preview.runnerName}, so this one can’t be registered under that name. {decidesRunners && 'Ask for another name, and the terminal says how to go on.'}</p>}
                  {decidesRunners ? <>
                  <p className="t-body text-muted">Register only if you started this request and the code matches your terminal. A registered runner receives the prompts and repository input of the work it takes until it is removed.</p>
                  <div className="flex gap-s3">
                    <Button variant="primary" pending={pending} onClick={() => void decide(preview.nameTaken ? 'decline_name' : 'approve')}>{preview.nameTaken ? 'Ask for another name' : preview.replacingRunnerId ? 'Replace this runner' : 'Register this runner'}</Button>
                    <Button pending={pending} onClick={() => void decide('deny')}>Deny</Button>
                  </div>
                  </> : <p role="alert" className="t-body text-muted">Only the owner or an administrator can register a runner. Ask one to approve this code.</p>}
                </>}
                {preview && preview.code === code && preview.subject !== 'runner' && <>
                  <FactsPanel>
                    <FactRow term="Machine">{preview.machineName}</FactRow>
                    <FactRow term="Operating system">{preview.os}</FactRow>
                    <FactRow term="Request IP address">{preview.ip}</FactRow>
                    <FactRow term="Your IP address">{preview.approverIp}</FactRow>
                    <FactRow term="Requested">{preview.ageSeconds} seconds ago</FactRow>
                    <FactRow term="Code">{preview.code}</FactRow>
                    <FactRow term="Access">Your membership: capture sessions and use project memory.{me.data.member.role === 'admin' ? ' This machine can also administer Myco. Register a runner separately to run Myco’s work.' : ''}</FactRow>
                  </FactsPanel>
                  <p className="t-body text-muted">Machine name and operating system are reported by the requesting machine.</p>
                  {preview.ip !== preview.approverIp && <p role="alert" className="t-body text-muted">The request IP differs from yours. Check that this is the machine you are signing in, especially over SSH.</p>}
                  {preview.alreadyYours && <p className="t-body text-muted">This machine is already one of your machines.</p>}
                  <p className="t-body text-muted">Approve only if you started this sign-in and the code matches your terminal. Someone else asking you to approve their code can gain access as you.</p>
                  <div className="flex gap-s3">
                    <Button variant="primary" pending={pending} onClick={() => void decide('approve')}>Approve this machine</Button>
                    <Button pending={pending} onClick={() => void decide('deny')}>Deny</Button>
                  </div>
                </>}
              </>}
      {error && <p role="alert" className="t-body text-bad">{error}</p>}
    </Card>
  </main>;
}
