import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useStatus } from '../../../hooks/use-status';
import { live } from '../../../lib/live';
import { DASHBOARD_BACKUP_LIMITS, EXPORT_TOO_LARGE_WORDS, HOSTED_BACKUP_PAUSE_NOTICE, UNKNOWN_RECORD_RESTORE_REFUSAL } from '@goondocks/myco-shared/backup-words';
import { permissionOf, useMe } from '../../../hooks/use-me';
import { Button, buttonVariants, Card, ConfirmDialog, ErrorState, ExternalLink, LoadingState, MoreMenu, errorWords, StatusChip, Switch } from '../../../design';
import { useBackups, useRestoreJob, type BackupRow, type RestoreJob, type RestoreOutcome, type RestorePreview } from '../../../hooks/use-backups';
import { useForgetUnsettledExport, useRecovery } from '../../../hooks/use-recovery';
import type { RecoveryProducerStatus, RecoveryStatus } from '../health/wire';
import { cn } from '../../../lib/cn';
import { AdminSection, RowCard } from '../AdminFrame';
import {
  BACKUP_ACCESS_COMMAND, attemptWords, availableWords, backupDate, cadenceWords, countsWords, latestWords, RECOVERY_UNAVAILABLE_WORDS, restoreWords, retiredFormatWords, sizeLabel, verificationWords, whenLabel,
} from '../health/words';
import { ApiError } from '../../../lib/api';

const RECOVERY_PROCEDURE = 'https://github.com/goondocks-co/myco/blob/main/docs/architecture/deployment-recovery.md';
const SERVER_BACKUP = 'https://github.com/goondocks-co/myco/blob/main/docs/self-hosting.md#back-up-and-restore';


/** A failed request in words chosen by its status or refusal code, never the server's own sentence. */
const failure = (error: unknown): string => error instanceof ApiError && error.code === 'artifact_format_retired'
  ? retiredFormatWords(typeof error.body === 'object' && error.body !== null ? Reflect.get(error.body, 'restoresOn') : null)
  : error instanceof ApiError && error.code === 'export_too_large' ? EXPORT_TOO_LARGE_WORDS
  : error instanceof ApiError && error.code === UNKNOWN_RECORD_RESTORE_REFUSAL.code ? UNKNOWN_RECORD_RESTORE_REFUSAL.message
  : errorWords(error).title;

const FOLLOWED_RESTORE = ['restore-followed'] as const;

/** The import started, continued or stopped here, held for the dashboard's session so closing Backups never loses it. */
function useFollowedRestore(): [string | null, (id: string | null) => void] {
  const client = useQueryClient();
  const query = useQuery({ queryKey: FOLLOWED_RESTORE, queryFn: () => client.getQueryData<string | null>(FOLLOWED_RESTORE) ?? null, gcTime: Infinity, ...live('still') });
  return [query.data ?? null, (id) => client.setQueryData(FOLLOWED_RESTORE, id)];
}

/** The anchor of the exports made here, inside Settings › Advanced › Backups. */
export const BACKUP_COPIES_ANCHOR = 'backup-copies';

/** Each session an import placed that its export could not carry everything for, in its own words; the rest counted. */
function ImportNotes({ notes }: { notes: NonNullable<RestoreOutcome['sessionNotes']> }) {
  if (notes.length === 0) return null;
  const short = notes.filter((note) => note.words.length > 1);
  const rest = notes.length - short.length;
  return (
    <ul className="flex flex-col gap-s1" data-import-notes="">
      {short.map((note) => (
        <li key={`${note.projectId}/${note.sessionId}`} className="t-small text-muted" data-import-note={note.sessionId}>
          <span className="text-ink">Session {note.sessionId}:</span> {note.words.join(' ')}
        </li>
      ))}
      {rest > 0 && <li className="t-small text-muted" data-import-note="">{rest.toLocaleString()} {rest === 1 ? 'other session was' : 'other sessions were'} imported with nothing else left out.</li>}
    </ul>
  );
}

/**
 * The exports made here: the small export an admin makes for importing into a server, each with its import behind a
 * preview and a confirm, then automatic recovery, the backup the server makes on its own clock.
 */
export function BackupsSection() {
  const status = useStatus();
  const target = status.data?.target;
  const backupPermission = permissionOf(useMe().data, 'backups');
  const backups = useBackups();
  const [confirming, setConfirming] = useState<{ row: BackupRow; preview: RestorePreview } | null>(null);
  const [adopt, setAdopt] = useState(false);
  const [adoptAsked, setAdoptAsked] = useState(false);
  const [startedHere, setStartedHere] = useFollowedRestore();

  const rows = backups.list.data?.pages.flatMap((page) => page.backups) ?? [];
  const retention = backups.create.data?.retention.recordingErrorClass !== undefined
    ? backups.create.data.retention : backups.list.data?.pages[0]?.retention?.outcome;
  const lastFailure = backups.list.data?.pages[0]?.retention?.lastFailure;
  const latest = backups.list.data?.pages[0]?.restore ?? null;
  // A restore started, continued or stopped here is followed to its end; another is shown while it runs or after it stopped.
  // Its progress has one home, the followed job, which every restore, continue and stop answer also writes.
  const shownId = startedHere ?? (latest !== null && latest.state !== 'complete' ? latest.id : null);
  const followed = useRestoreJob(shownId);
  const restore: RestoreJob | null = followed.data?.job ?? (latest !== null && latest.id === shownId ? latest : null);
  const openRestore = (row: BackupRow) => {
    setStartedHere(null);
    backups.restore.reset();
    backups.preview.mutate(row.id, { onSuccess: (preview) => { setAdopt(false); setAdoptAsked(false); setConfirming({ row, preview }); } });
  };
  const actionError = backups.create.error ?? backups.pin.error ?? backups.preview.error ?? backups.verify.error;
  const skips = restore?.state !== 'complete' ? [] : Object.entries(restore.outcome.tables).filter(([, t]) => t.skipped !== undefined && t.skipped !== 'retired');
  const restoreSays = restore === null ? null : restoreWords(restore);

  return (
    <AdminSection
      nested
      id={BACKUP_COPIES_ANCHOR}
      title="Exports"
      description={`An export is a copy of this server’s records for importing into a server, which adds the records it is missing. Its records are read together, at one moment. It can be made while this server holds up to ${DASHBOARD_BACKUP_LIMITS.rows.toLocaleString()} records and about ${DASHBOARD_BACKUP_LIMITS.bytes / 1_048_576} MiB of them by Myco’s cautious estimate. It leaves out attachment and transcript files, settings and stored keys, and an import rebuilds some of what it carries, so it is not a backup.`}
      actions={<Button variant="primary" disabled={!backupPermission.allowed} pending={backups.create.isPending} onClick={() => backups.create.mutate()}>Create export</Button>}
    >
      {!backupPermission.allowed && <p className="t-small text-muted">{backupPermission.reason ?? 'Only an admin can manage exports.'}</p>}
      <p className="max-w-measure t-small text-muted" data-testid="export-purpose">
        An export carries records into another server. To back up this server, run <code className="t-mono text-ink-2">myco server backup</code>:{' '}
        <ExternalLink href={SERVER_BACKUP}>back up and restore a server</ExternalLink>.
      </p>
      {target === 'cloudflare' && <p className="max-w-measure t-small text-muted" data-testid="stored-data-hold">
        Deleted session data, attachments and exports are kept for 30 days before they are removed. Released full recovery copies are not kept.
      </p>}
      {target === 'cloudflare' && <p className="max-w-measure t-small text-muted">
        Cloudflare Time Travel can put this database back to a recent point: up to 30 days on Workers Paid or 7 days on Free.
        It restores in place; keep a separate copy for losing the database or account.
        Read the operator recovery procedure before restoring: Myco does not yet coordinate this with work in progress.
      </p>}
      {retention?.state === 'failed' && (
        <Card role="status" className="t-body text-warn" data-backup-retention-failed="">
          Export retention failed. Create an export to retry retention.
        </Card>
      )}
      {retention?.state !== 'failed' && lastFailure !== undefined && <Card role="status" className="t-body text-warn" data-backup-retention-last-failure="">
        Export retention failed on {backupDate(lastFailure.at)}; it is retrying as it works through older exports.
      </Card>}
      {retention?.state === 'changed' && <Card role="status" className="t-body text-warn">
        Retention changed while pruning; the next export decides again.
      </Card>}
      {retention?.state === 'deferred' && <Card role="status" className="t-body text-warn" data-backup-retention-deferred="">
        Export retention is waiting for the export index to finish building; no exports are removed until it is ready.
      </Card>}
      {retention?.state === 'pruned' && retention.deferred > 0 && <Card role="status" className="t-body text-warn" data-backup-retention-deferred="">
        {retention.deferred.toLocaleString()} old {retention.deferred === 1 ? 'export is' : 'exports are'} waiting to be removed until an import finishes.
      </Card>}
      {retention?.state === 'pruned' && retention.remaining === true && <Card role="status" className="t-body text-muted">
        More old exports are being removed in the background.
      </Card>}
      {retention?.recordingErrorClass !== undefined && <Card role="status" className="t-body text-warn">
        Export saved; retention status could not be recorded.
      </Card>}
      {actionError !== null && <p role="alert" className="t-small text-bad">{failure(actionError)}</p>}
      {backups.list.isPending ? <LoadingState label="Reading the exports" count={2} />
        : backups.list.error !== null ? <ErrorState error={backups.list.error} onRetry={() => void backups.list.refetch()} />
        : rows.length === 0 ? <p className="t-body text-muted">No exports yet. The first one is a click away.</p>
        : (
          <RowCard label="Exports">
            {rows.map((row) => (
              <div key={row.id} className="flex flex-wrap items-center gap-x-s3 gap-y-s2 px-s4 py-s3" data-health-backup="">
                <div className="flex min-w-0 flex-1 flex-col gap-s1">
                  <span className="flex flex-wrap items-center gap-s2">
                    <span className="t-body font-medium text-ink">{backupDate(row.created_at)}</span>
                    {row.pinned === 1 && <StatusChip>Pinned</StatusChip>}
                    {row.verification.detail === 'absent' && <StatusChip tone="bad">File missing</StatusChip>}
                    {row.verification.state === 'failed' && row.verification.detail !== 'absent' && <StatusChip tone="bad">Check failed</StatusChip>}
                  </span>
                  <span className="t-small text-muted">{sizeLabel(row.size_bytes)} · schema version {row.schema_version} · {verificationWords(row.verification)}</span>
                </div>
                <span className="flex shrink-0 items-center gap-s1">
                  {row.verification.detail !== 'absent' && (
                    backupPermission.allowed && <a className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }))} href={`/api/backups/${encodeURIComponent(row.id)}/artifact`} download>Download</a>
                  )}
                  <MoreMenu
                    label={`More for the export of ${backupDate(row.created_at)}`}
                    items={[
                      { label: row.pinned === 1 ? 'Unpin' : 'Pin', disabled: !backupPermission.allowed || backups.pin.isPending, onSelect: () => backups.pin.mutate({ id: row.id, pinned: row.pinned !== 1 }) },
                      { label: 'Check this export', disabled: !backupPermission.allowed || backups.verify.isPending, onSelect: () => backups.verify.mutate(row.id) },
                      { label: 'Import…', tone: 'danger', disabled: !backupPermission.allowed || row.verification.detail === 'absent' || backups.preview.isPending || backups.restore.isPending || restore?.state === 'running', onSelect: () => openRestore(row) },
                    ]}
                  />
                </span>
              </div>
            ))}
          </RowCard>
        )}
      {backups.list.hasNextPage && <Button variant="ghost" pending={backups.list.isFetchingNextPage} onClick={() => void backups.list.fetchNextPage()}>Show older exports</Button>}
      {restore !== null && restoreSays !== null && (
        <Card role="status" className="flex flex-col gap-s1" data-health-restored="" data-restore-state={restore.state}>
          <p className={cn('t-body', restore.state === 'failed' ? 'text-bad' : 'text-ink')}>{restoreSays.title}</p>
          {restoreSays.detail !== null && <p className="t-small text-muted" data-restore-detail="">{restoreSays.detail}</p>}
          {followed.isError && <p className="t-small text-warn" data-restore-unread="">Couldn’t read this import’s progress just now; this is the last progress read.</p>}
          {restore.state === 'running' && (
            <span className="flex flex-wrap gap-s2">
              {restore.awaitingDocuments && <Button variant="primary" disabled={!backupPermission.allowed || backups.stopRestore.isPending} pending={backups.continueRestore.isPending}
                onClick={() => { setStartedHere(restore.id); backups.continueRestore.mutate(restore.id); }}>Continue import</Button>}
              <Button variant="ghost" disabled={!backupPermission.allowed || backups.continueRestore.isPending} pending={backups.stopRestore.isPending}
                onClick={() => { setStartedHere(restore.id); backups.stopRestore.mutate(restore.id); }}>Stop import</Button>
            </span>
          )}
          {(backups.continueRestore.error ?? backups.stopRestore.error) !== null && <p role="alert" className="t-small text-bad">{failure(backups.continueRestore.error ?? backups.stopRestore.error)}</p>}
          {restore.state === 'complete' && restore.outcome.retiredNotice !== undefined && <p className="t-small text-warn" data-restore-retired="">{restore.outcome.retiredNotice}</p>}
          {skips.map(([table, t]) => <p key={table} className="t-small text-warn">{table.replace(/_/g, ' ')}: {t.skipped}</p>)}
          {restore.state !== 'running' && restore.outcome.publicationNote !== undefined &&
            <p className="t-small text-muted">{restore.outcome.publicationNote}</p>}
          {restore.state === 'complete' && <ImportNotes notes={restore.outcome.sessionNotes ?? []} />}
        </Card>
      )}
      <ConfirmDialog
        open={confirming !== null}
        onOpenChange={(open) => { if (!open) { setConfirming(null); backups.restore.reset(); } }}
        title={confirming === null ? 'Import this export?' : `Import the export from ${backupDate(confirming.preview.header.createdAt)}?`}
        description="Myco adds the records from this export that this server is missing and can take, and rebuilds each session’s turns from them. Deletions and archived transcript parts the export records still apply here, so a session the export records as deleted loses its parent links here, and a transcript part it records as archived is read from the archive instead of this server’s copy. What Myco already knows it will skip is listed below; the result says how many records it added, which tables it skipped and, for each session, what the export did not carry. A session this server has deleted stays deleted."
        confirmLabel="Add the missing records"
        tone="primary"
        pending={backups.restore.isPending}
        confirmDisabled={confirming?.preview.restore?.allowed !== true}
        error={backups.restore.error !== null ? failure(backups.restore.error)
          : adoptAsked && !adopt ? 'Turn on the switch above to import an export from another server.' : null}
        onConfirm={() => {
          if (confirming === null) return;
          if (confirming.preview.restore?.allowed !== true) return;
          if (confirming.preview.foreignLineage && !adopt) { setAdoptAsked(true); return; }
          backups.restore.mutate({ id: confirming.row.id, allowForeignLineage: adopt }, { onSuccess: (result) => { setStartedHere(result.job.id); setConfirming(null); } });
        }}
      >
        {confirming !== null && (
          <>
            <p className="t-small text-muted" data-restore-counts="">It holds {countsWords(Object.fromEntries(Object.entries(confirming.preview.header.counts).map(([table, count]) => {
              const outcome = confirming.preview.tables?.[table];
              return [table, count - (outcome?.skipped === 'retired' ? outcome.rows : 0)];
            })))}</p>
            {confirming.preview.retiredNotice !== undefined && <p className="t-small text-warn" data-restore-retired="">{confirming.preview.retiredNotice}</p>}
            {Object.entries(confirming.preview.tables ?? {}).filter(([, table]) => table.skipped !== undefined && table.skipped !== 'retired').map(([name, table]) => (
              <p key={name} className="t-small text-warn" data-restore-skipped="">
                Will skip {table.rows.toLocaleString()} {name.replace(/_/g, ' ')}: {table.skipped}
              </p>
            ))}
            {confirming.preview.restore?.allowed !== true && (
              <p className="t-small text-muted" data-restore-reason="">{confirming.preview.restore?.reason ?? 'Import permission is unavailable. Refresh the preview.'}</p>
            )}
            {confirming.preview.foreignLineage && (
              <div className="flex items-start gap-s3 rounded-control bg-warn-bg p-s3">
                <Switch id="restore-adopt" checked={adopt} onCheckedChange={setAdopt} />
                <label htmlFor="restore-adopt" className="t-small text-ink">
                  This export comes from another server. Its people are listed here without access until the owner re-admits them.
                </label>
              </div>
            )}
            {confirming.preview.authorityExcluded?.notice !== undefined && (
              <p className="t-small text-muted" data-restore-authority-excluded="">{confirming.preview.authorityExcluded.notice}</p>
            )}
          </>
        )}
      </ConfirmDialog>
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
