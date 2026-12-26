import { useState } from 'react';
import { useStatus } from '../../../hooks/use-status';
import { HOSTED_BACKUP_PAUSE_NOTICE } from '@goondocks/myco-shared/backup-words';
import { Card, ConfirmDialog, ExternalLink, LoadingState, MoreMenu, errorWords } from '../../../design';
import { useForgetUnsettledExport, useRecovery } from '../../../hooks/use-recovery';
import type { RecoveryProducerStatus, RecoveryStatus } from '../health/wire';
import { cn } from '../../../lib/cn';
import { AdminSection } from '../AdminFrame';
import {
  BACKUP_ACCESS_COMMAND, attemptWords, availableWords, cadenceWords, latestWords, RECOVERY_UNAVAILABLE_WORDS, whenLabel,
} from '../health/words';

const RECOVERY_PROCEDURE = 'https://github.com/goondocks-co/myco/blob/main/docs/architecture/deployment-recovery.md';
const SERVER_BACKUP = 'https://github.com/goondocks-co/myco/blob/main/docs/self-hosting.md#back-up-and-restore';

/** How an operator backs up this server, then automatic recovery, the backup the server makes on its own clock. */
export function BackupsSection() {
  const hosted = useStatus().data?.target === 'cloudflare';
  return (
    <AdminSection nested id="server-backup" title="Back up this server">
      <p className="max-w-measure t-small text-muted" data-testid="server-backup">
        To back up this server, run <code className="t-mono text-ink-2">myco server backup</code>:{' '}
        <ExternalLink href={SERVER_BACKUP}>back up and restore a server</ExternalLink>.
      </p>
      {hosted && <p className="max-w-measure t-small text-muted" data-testid="stored-data-hold">
        Deleted session data and attachments are kept for 30 days before they are removed. Released full recovery copies are not kept.
      </p>}
      {hosted && <p className="max-w-measure t-small text-muted">
        Cloudflare Time Travel can put this database back to a recent point: up to 30 days on Workers Paid or 7 days on Free.
        It restores in place; keep a separate copy for losing the database or account.
        Read the operator recovery procedure before restoring: Myco does not yet coordinate this with work in progress.
      </p>}
      <RecoveryCard />
    </AdminSection>
  );
}

/**
 * Automatic recovery, as the owner reads it: whether it is set up, when the
 * next attempt is due, what the last one did, and what data exists. Read only,
 * but for forgetting an export that never settled.
 */
/** Whether the recovery answer is a producer's, which says what it is doing, rather than that this server runs none. */
function runsAProducer(answer: RecoveryStatus | undefined): answer is RecoveryProducerStatus {
  return answer?.supported === true;
}

function RecoveryCard() {
  const recovery = useRecovery();
  // Read at each render: a deadline is weighed against the clock when the answer arrives, not when the page opened.
  const now = Date.now();
  // A Deployment with no producer says so in its answer, and nothing about attempts or a schedule follows.
  const answer = recovery.data;
  const unsupportedHere = answer?.supported === false;
  const producer = runsAProducer(answer) ? answer : null;
  const held = producer?.schedule ?? null;
  const schedule = held !== null && 'unreadable' in held ? null : held;
  const unreadable = held !== null && 'unreadable' in held ? held.unreadable : null;
  // The producer's answer stands on its own: an unreadable schedule hides the cadence, not the attempt.
  const attempt = producer?.attempt ?? null;
  const stage = producer?.stage ?? null;
  const form = producer?.form ?? 'staging';
  const [cadenceBefore, cadenceAfter] = schedule === null ? [] : cadenceWords(schedule, now).split(BACKUP_ACCESS_COMMAND);
  return (
    <Card className="flex flex-col gap-s3" data-health-recovery="">
      <h3 className="t-h3 text-ink">Automatic recovery</h3>
      {recovery.isPending && <LoadingState label="Reading automatic recovery" count={1} />}
      {unsupportedHere && (
        <p className="t-body text-muted" data-testid="recovery-unavailable">{RECOVERY_UNAVAILABLE_WORDS}</p>
      )}
      {recovery.error !== null && (
        <p className="t-body text-warn" data-testid="recovery-unreadable">Automatic recovery could not be read: {errorWords(recovery.error).title.toLowerCase()}.</p>
      )}
      {unreadable !== null && (
        <>
          <p className="t-body text-warn" data-testid="recovery-unreadable">{unreadable}</p>
          <p className="t-body text-muted" data-testid="recovery-latest">{attemptWords(attempt, stage, form)}</p>
        </>
      )}
      {producer?.error === 'export_unsettled' && <ForgetUnsettledExport forgettableAt={producer.unsettledExport?.forgettableAt ?? null} now={now} />}
      {schedule !== null && (
        <>
          {form === 'staging' && <p className="t-small text-warn">{HOSTED_BACKUP_PAUSE_NOTICE}</p>}
          <p className="t-body text-ink" data-testid="recovery-cadence">{cadenceBefore}{cadenceAfter !== undefined && <><code className="t-mono text-ink-2">{BACKUP_ACCESS_COMMAND}</code>{cadenceAfter}</>}</p>
          <p className="t-body text-muted" data-testid="recovery-latest">{latestWords(schedule, form)}</p>
          <p className={cn('t-body', schedule.available.state === 'staged' ? 'text-warn' : 'text-muted')} data-testid="recovery-available">
            {availableWords(schedule.available)}
          </p>
          <p className="max-w-measure t-small text-muted">
            How often it runs is “Back up every”, below.
            {form === 'artifact'
              ? ' Restoring from an artifact is an operator command: see the '
              : ' Turning a staging into a verified artifact, and restoring from one, are operator commands: see the '}
            <ExternalLink href={RECOVERY_PROCEDURE}>recovery procedure</ExternalLink>.
          </p>
        </>
      )}
    </Card>
  );
}

/**
 * The way out of an export that never settles: every later attempt waits on
 * it and fails. Once the provider has said nothing of it for long enough to
 * take it as ended, an admin may have it forgotten, behind a confirm; until
 * then the page says when.
 */
function ForgetUnsettledExport({ forgettableAt, now }: { forgettableAt: number | null; now: number }) {
  const forget = useForgetUnsettledExport();
  const [confirming, setConfirming] = useState(false);
  const early = forgettableAt !== null && forgettableAt > now;
  const words = forget.data !== undefined
    ? (forget.data.forgotten === null ? 'No earlier export was recorded; the next attempt starts its own.' : `The export attempt ${forget.data.forgotten.attempt} requested is forgotten; the next attempt starts its own.`)
    : null;
  return (
    <div className="flex flex-col gap-s2 rounded-control bg-warn-bg p-s3" data-testid="recovery-unsettled">
      <div className="flex items-start justify-between gap-s3">
        <p className="t-small text-ink">
          The last attempt stopped because an export an earlier attempt started never said it ended, and every attempt waits on it.
          {early
            ? ` It was reported running too recently to be taken as ended; it can be forgotten ${whenLabel(forgettableAt!, now)}.`
            : ' Nothing has been heard of it for long enough to take it as ended: forget it so the next attempt starts its own.'}
        </p>
        <MoreMenu
          label="More for automatic recovery"
          items={[{ label: 'Forget the earlier export', tone: 'danger', disabled: early || forget.isPending, onSelect: () => { forget.reset(); setConfirming(true); } }]}
        />
      </div>
      {words !== null && <p className="t-small text-muted">{words}</p>}
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Forget the earlier export?"
        description="Only do this if that export is no longer running. The next attempt then starts an export of its own."
        confirmLabel="Forget the earlier export"
        pending={forget.isPending}
        error={forget.error === null ? null : `It was not forgotten: ${errorWords(forget.error).title.toLowerCase()}.`}
        onConfirm={() => forget.mutate(undefined, { onSuccess: () => setConfirming(false) })}
      />
    </div>
  );
}
