import { KEY_DAYS } from '@goondocks/myco-shared/key-lifetime';
import type { IssuedTelemetryKey, TelemetryKeyList } from '@goondocks/myco-shared/telemetry-key-contract';
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { Button, CommandBlock, ConfirmDialog, Dialog, DialogContent, DialogFooter, Disclosure, ErrorState, errorWords, Input, type Tone } from '../../../design';
import { deleteJson, fetchJson, postJson } from '../../../lib/api';
import { formatCount, formatNumber } from '../../../lib/format';
import { live } from '../../../lib/live';
import { ConnectionRow } from './ConnectionRow';

type TelemetryKey = TelemetryKeyList['keys'][number];
const liveKey = (key: TelemetryKey, now: number) =>
  key.revokedAt === null && key.rotatedTo === null && key.expiresAt > now;

const PATH = '/api/telemetry/keys';
const QUERY = ['telemetry-keys'];

/** Where an older link to the telemetry keys lands on Connections: before the first key, whether or not one exists. */
export const TELEMETRY_ANCHOR = 'telemetry';

/** `GET /api/telemetry/keys`: the address a sender reports to, and every key. */
export function useTelemetryKeys() {
  return useQuery({ queryKey: QUERY, queryFn: ({ signal }) => fetchJson<TelemetryKeyList>(PATH, signal), ...live('still') });
}

/** The OpenTelemetry environment a launcher sets to report here with a key, the key itself written as a placeholder. */
export const telemetryEnvironment = (endpoint: string, header = 'Authorization=Bearer%20<the key>'): string =>
  [`OTEL_EXPORTER_OTLP_ENDPOINT=${endpoint}`, `OTEL_EXPORTER_OTLP_HEADERS="${header}"`, 'OTEL_EXPORTER_OTLP_PROTOCOL=http/json'].join('\n');

/** Ended keys show how intake stopped, even when they still have reports. */
function telemetryStatus(key: TelemetryKey, now: number): { words: string; tone: Tone } {
  if (key.revokedAt !== null) return { words: 'Revoked', tone: 'neutral' };
  if (key.rotatedTo !== null) return { words: 'Rotated', tone: 'neutral' };
  if (!liveKey(key, now)) return { words: 'Expired', tone: 'warn' };
  if (key.quotaReached) return { words: 'Full', tone: 'warn' };
  if (key.lastUsedAt === null) return { words: 'Never used', tone: 'neutral' };
  return key.accepted > 0 ? { words: 'Reporting', tone: 'ok' } : { words: 'Quiet', tone: 'neutral' };
}

/** Why a live key's reports reach no session. */
const UNDELIVERED: Record<NonNullable<TelemetryKey['undelivered']>, string> = {
  creator_left: 'This key delivers nothing: the person who made it is no longer on this server.',
  no_project: 'This key delivers nothing: the person who made it is no longer in any Project.',
};

/** The gap between when the launcher's last report says it happened and when it arrived, in plain words. */
export function skewWords(skewMs: number): string {
  const seconds = Math.round(Math.abs(skewMs) / 1000);
  if (seconds === 0) return 'The report arrived within a second of its stated time.';
  const span = formatCount(seconds, 'second');
  return skewMs > 0
    ? `Its last report arrived ${span} after the time it carries: delivery was slow, or this launcher’s clock runs behind this server’s.`
    : `Its last report carries a time ${span} after it arrived: this launcher’s clock runs ahead of this server’s.`;
}

const rejectedWords = (n: number): string => (n === 0 ? 'none rejected' : `${formatNumber(n)} rejected`);

function keyEnd(key: TelemetryKey, now: number): string {
  if (key.revokedAt !== null) return `Removal requested ${new Date(key.revokedAt).toLocaleString()}`;
  const date = new Date(key.expiresAt).toLocaleString();
  if (key.rotatedTo !== null) return `Rotated ${date}`;
  return `${key.expiresAt > now ? 'Expiry' : 'Expired'} ${date} · ${formatCount(key.ttlDays, 'day')}`;
}

export function TelemetryRows({ endpoint, keys, retentionDays }: TelemetryKeyList) {
  const client = useQueryClient();
  const refresh = () => client.invalidateQueries({ queryKey: QUERY });
  const revoke = useMutation({ mutationFn: (id: string) => postJson(`${PATH}/${encodeURIComponent(id)}/revoke`), onSuccess: refresh });
  const forget = useMutation({ mutationFn: (id: string) => deleteJson(`${PATH}/${encodeURIComponent(id)}`), onSuccess: refresh });
  const [rotating, setRotating] = useState<TelemetryKey | null>(null);
  const [revoking, setRevoking] = useState<TelemetryKey | null>(null);
  const now = Date.now();
  return (
    <>
      {keys.map((key) => (
        <ConnectionRow
          key={key.id}
          kind="telemetry"
          label={key.label}
          use="A launcher that reports which session started which, and when. Optional: a launcher that names its own session when it starts another needs no key."
          status={telemetryStatus(key, now)}
          note={<>
            <p>{keyEnd(key, now)}</p>
            <p>{key.revokedAt !== null ? (key.cleanupDone ? 'Reports removed' : 'Cleanup pending') : key.lastUsedAt === null ? 'No report yet' : `Last report ${agoWords(key.lastUsedAt, now)}`}
              {` · ${formatNumber(key.accepted)} accepted, ${rejectedWords(key.rejected)} in the last day`}</p>
            {key.revokedAt === null && <p>Rotation and expiry stop new reports. Existing reports stay for up to {formatCount(retentionDays, 'day')} from receipt. The key disappears when its data ages out.</p>}
            {liveKey(key, now) && <p>{`${formatNumber(key.usedSpans)} of ${formatNumber(key.spanQuota)} reports kept · about ${formatNumber(key.dailySpans)} a day. Once ${formatNumber(key.spanQuota)} are kept, new reports are turned away until older ones are removed.`}</p>}
            {key.undelivered !== null && <p>{UNDELIVERED[key.undelivered]}</p>}
            {key.clockSkewMs !== null && <p>{skewWords(key.clockSkewMs)}</p>}
          </>}
          actions={key.revokedAt === null
            ? <>
              {liveKey(key, now) && <Button size="sm" onClick={() => setRotating(key)}>Rotate</Button>}
              <Button size="sm" variant="ghost" onClick={() => { revoke.reset(); setRevoking(key); }}>Remove</Button>
            </>
            : key.cleanupDone && <Button size="sm" variant="ghost" disabled={forget.isPending} onClick={() => forget.mutate(key.id)}>Remove record</Button>}
        >
          {liveKey(key, now) && (
            <Disclosure summary="How a launcher uses this key">
              <div className="flex flex-col gap-s2" data-telemetry-usage="">
                <p className="t-small text-muted">Set these in the launcher’s environment. The key was shown once, when it was made; it goes after “Bearer%20”.</p>
                <CommandBlock command={telemetryEnvironment(endpoint)} />
              </div>
            </Disclosure>
          )}
        </ConnectionRow>
      ))}
      {rotating && <Dialog open onOpenChange={open => { if (!open) setRotating(null); }}>
        <DialogContent title={`Rotate ${rotating.label}`}>
          <TelemetryKeyForm prior={rotating} onDone={() => setRotating(null)} />
        </DialogContent>
      </Dialog>}
      {forget.error && <ErrorState error={forget.error} />}
      <ConfirmDialog
        open={revoking !== null}
        title="Remove this telemetry key?"
        description="This key stops accepting reports. Myco deletes its existing reports in the background, then removes the key record. Sessions and other keys stay."
        confirmLabel="Remove key"
        onOpenChange={(open) => { if (!open) setRevoking(null); }}
        onConfirm={() => { if (revoking !== null) revoke.mutate(revoking.id, { onSuccess: () => setRevoking(null) }); }}
        pending={revoke.isPending}
        error={revoke.error ? `Nothing changed: ${errorWords(revoke.error).title.toLowerCase()}.` : null}
      />
    </>
  );
}

/** Names a new telemetry key, then shows its address and header once. The key is held only while this form is open. */
export function TelemetryKeyForm({ prior, onDone }: { prior?: TelemetryKey; onDone: () => void }) {
  const client = useQueryClient();
  const [days, setDays] = useState(String(KEY_DAYS.default));
  const issue = useMutation({
    gcTime: 0,
    mutationFn: (label: string) => prior
      ? postJson<IssuedTelemetryKey>(`${PATH}/${encodeURIComponent(prior.id)}/rotate`)
      : postJson<IssuedTelemetryKey>(PATH, { label, expires_in_days: Number(days) }),
    // The key is shown once, so nothing holds it back.
    onSuccess: () => { void client.invalidateQueries({ queryKey: QUERY }); },
  });
  const [label, setLabel] = useState('');
  const [revealed, setRevealed] = useState<IssuedTelemetryKey | null>(null);
  const close = () => { setLabel(''); setRevealed(null); issue.reset(); onDone(); };
  if (revealed !== null) {
    return (
      <div className="flex flex-col gap-s3">
        <CommandBlock caption="Set these in the launcher’s environment" command={telemetryEnvironment(revealed.endpoint, revealed.headers)} />
        <p className="t-small text-muted">Save this now. The key is not shown again. It expires {new Date(revealed.expiresAt).toLocaleString()}.</p>
        <DialogFooter><Button onClick={close}>Done</Button></DialogFooter>
      </div>
    );
  }
  return (
    <form className="flex flex-col gap-s3" onSubmit={(event) => { event.preventDefault(); issue.mutate(label.trim(), { onSuccess: setRevealed }); }}>
      {prior
        ? <p>The current key stops working immediately. Existing reports keep their normal retention period. Save the new key in the launcher. It lasts {formatCount(prior.ttlDays, 'day')}.</p>
        : <>
          <label className="t-small text-muted" htmlFor="telemetry-key-name">Name it after the launcher</label>
          <Input id="telemetry-key-name" required maxLength={80} value={label} onChange={(event) => setLabel(event.target.value)} />
          <label className="t-small text-muted" htmlFor="telemetry-key-days">Lifetime in days ({KEY_DAYS.min}–{KEY_DAYS.max})</label>
          <Input id="telemetry-key-days" type="number" min={KEY_DAYS.min} max={KEY_DAYS.max} required value={days} onChange={event => setDays(event.target.value)} />
        </>}
      {issue.error && <ErrorState error={issue.error} />}
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={close}>Cancel</Button>
        <Button type="submit" variant="primary" disabled={issue.isPending || (!prior && label.trim() === '')}>{prior ? 'Rotate key' : 'Create key'}</Button>
      </DialogFooter>
    </form>
  );
}
