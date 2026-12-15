import type { ReactNode } from 'react';
import type { StorageAnswer } from '@goondocks/myco-shared/storage-contract';
import { dateTimeWords, dayWords } from '@goondocks/myco-shared/time-words';
import { Card, ErrorState, LoadingState, Progress, ReadState, Stat } from '../../../design';
import { useSettings } from '../../../hooks/use-settings';
import { useStorage } from '../../../hooks/use-storage';
import { formatCount, formatNumber, formatStorageBytes } from '../../../lib/format';
import { AdminSection, RowCard } from '../AdminFrame';
import { GroupCard } from './AdvancedGroups';
import { groupsOf } from './catalogue';
import { figureWords, kindLabel, leftWords, UNKNOWN, unknownWords } from './storage-words';

const grownWords = (bytes: number): string => bytes > 0 ? `${formatStorageBytes(bytes)} a day` : bytes < 0 ? `Shrinking by ${formatStorageBytes(-bytes)} a day` : 'None';

const percentWords = (share: number, bytes: number): string => bytes > 0 && share < 0.005 ? 'under 1%' : `${Math.round(share * 100)}%`;

/** One part of the space: what it is, how large, and its share of the database where the estimate gives one. */
function Share({ label, bytes, share, note, least = false }: { label: ReactNode; bytes: number; share: number | null; note?: string; least?: boolean }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-s4 gap-y-s1 px-s4 py-s3" data-storage-share="">
      <div className="flex min-w-0 flex-[1_1_14rem] flex-col gap-s1">
        <span className="truncate t-body text-ink">{label}</span>
        {note !== undefined && <span className="t-small text-muted">{note}</span>}
      </div>
      <span className="t-small tabular-nums text-ink-2">{least ? 'At least about' : 'About'} {formatStorageBytes(bytes)}{share === null ? '' : ` · ${percentWords(share, bytes)}`}</span>
    </div>
  );
}

/** One daily row limit and what is known of its use. */
function DailyRows({ label, rows }: { label: string; rows: NonNullable<StorageAnswer['dailyRows']>['read'] }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-s4 gap-y-s1 px-s4 py-s3">
      <span className="t-body text-ink">{label}</span>
      <span className="t-small text-ink-2">Limit {figureWords(rows.limit, formatNumber)} · used today {figureWords(rows.used, formatNumber)}</span>
    </div>
  );
}

/** What an estimate that did not finish says: why there is none, or none newer, and when the next is. */
const retryWords = (retryAt: number | undefined): string => retryAt === undefined ? '' : ` It is tried again after ${dateTimeWords(retryAt)}.`;

function Space({ space }: { space: StorageAnswer['space'] }) {
  if (space.state === 'unknown') return <Card><p className="t-small text-muted" data-storage-space="unknown">{UNKNOWN}. {unknownWords(space.reason)}{retryWords(space.retryAt)}</p></Card>;
  const { kinds, projects, otherProjects, withoutProject, uncounted } = space;
  return (
    <>
      <p className="max-w-measure t-small text-muted" data-storage-space="known">
        Estimates, worked out {dateTimeWords(space.measuredAt)} from up to {formatNumber(space.sampleRows)} rows of each table, when the database held {formatStorageBytes(space.sizeBytes)}.
        {space.retryAt !== undefined && ` A newer estimate did not finish.${retryWords(space.retryAt)}`}
      </p>
      {!space.reliable && <p role="status" className="max-w-measure t-small text-warn" data-storage-unreliable="">
        This estimate is not reliable: it adds up to {formatStorageBytes(space.countedBytes)}, more than the database held. No shares are given.
      </p>}
      <RowCard label="Space by kind of record">
        {kinds.map(({ kind, bytes, share, partial }) => <Share key={kind} label={kindLabel(kind)} bytes={bytes} share={share} least={partial} note={partial ? 'Some of its tables are not counted.' : undefined} />)}
        {uncounted !== null && <Share label="Not counted" {...uncounted} note="Spare room in the database, and parts of it the estimate leaves out." />}
      </RowCard>
      <h3 className="t-h3 text-ink">By project</h3>
      <RowCard label="Space by project">
        {projects.map(({ projectId, name, bytes, share }) => <Share key={projectId} label={name ?? 'A project no longer here'} bytes={bytes} share={share} />)}
        {otherProjects.count > 0 && <Share label={`${formatCount(otherProjects.count, 'other project')} sampled`} bytes={otherProjects.bytes} share={otherProjects.share} />}
        <Share label="No one project" {...withoutProject} note="Records the whole server shares." />
      </RowCard>
    </>
  );
}

/** The plan picker, on a server whose database a plan limits. */
function Plan() {
  const settings = useSettings();
  const group = groupsOf('storage')[0]!;
  return (
    <AdminSection id={group.id} title={group.label} description={group.note}>
      {settings.isPending ? <LoadingState label="Loading settings" count={1} />
        : settings.isError ? <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
        : <GroupCard group={group} rows={new Map(settings.data.leaves.map((leaf) => [leaf.leaf, leaf]))} />}
    </AdminSection>
  );
}

/** The limit on its own, so it is said whether or not the size is known. */
function Limit({ size, limit, limitedBy }: StorageAnswer) {
  if (limit.state === 'unknown') return <span>Limit unknown. {unknownWords(limit.reason)}</span>;
  return (
    <>
      <span>{size.state === 'known' ? 'of' : 'It can hold'} {formatStorageBytes(limit.value)}{limitedBy === 'disk' ? ', about what its disk allows with the space free now' : ''}{size.state === 'known' && `; ${leftWords(size.value, limit.value)}`}</span>
      {size.state === 'known' && <Progress className="mt-s2" done={Math.min(size.value, limit.value)} total={limit.value} label="Share of the limit used, in bytes" />}
    </>
  );
}

function ReachesLimit({ reachesLimit, asOf }: StorageAnswer) {
  const label = 'Reaches its limit';
  if (reachesLimit.state === 'reached') return <Stat label={label} value="Now" context="It is at its limit. New sessions may not be saved until it has room." />;
  if (reachesLimit.state === 'estimated') return <Stat label={label} value={`Around ${dayWords(reachesLimit.at, asOf)}`} context="An estimate, from its size now and the growth recorded" />;
  return <Stat label={label} value={UNKNOWN} context={unknownWords(reachesLimit.reason)} />;
}

/** Storage: how full the database is, what limits it, and what holds the space. It only reads; the plan is the one thing set here. */
export function StorageSection() {
  const storage = useStorage();
  return (
    <ReadState data={storage.data} pending={storage.isPending} error={storage.error} onRetry={() => void storage.refetch()}
      label="storage" readAt={({ asOf }) => dateTimeWords(asOf)}>
      {(answer) => <Storage {...answer} />}
    </ReadState>
  );
}

function Storage(answer: StorageAnswer) {
  const { size, reusable, limitedBy, growth: { bytesPerDay, since }, dailyRows, space, asOf } = answer;
  return (
    <>
      <AdminSection id="storage-now" title="How full is the database?">
        <div className="grid gap-s4 md:grid-cols-3">
          <Stat label="Size now" value={figureWords(size, formatStorageBytes)} context={<>
            {size.state === 'unknown' && <span>{unknownWords(size.reason)} </span>}
            <Limit {...answer} />
          </>} />
          <Stat label="Growth" value={figureWords(bytesPerDay, grownWords)}
            context={bytesPerDay.state === 'unknown' ? unknownWords(bytesPerDay.reason) : since === null ? undefined : `Since ${dayWords(since, asOf)}`} />
          <ReachesLimit {...answer} />
        </div>
        {reusable?.state === 'known' && reusable.value > 0 && <p className="max-w-measure t-small text-muted">
          {formatStorageBytes(reusable.value)} of that is free inside the file. New records use it before the file grows.
        </p>}
      </AdminSection>
      {limitedBy === 'plan' && <Plan />}
      {dailyRows !== undefined && (
        <AdminSection id="daily-rows" title="Rows a day" description={dailyRows.read.used.state === 'unknown' ? unknownWords(dailyRows.read.used.reason) : undefined}>
          <RowCard label="Rows a day">
            <DailyRows label="Rows read" rows={dailyRows.read} />
            <DailyRows label="Rows written" rows={dailyRows.written} />
          </RowCard>
        </AdminSection>
      )}
      <AdminSection id="storage-space" title="What holds the space?"><Space space={space} /></AdminSection>
    </>
  );
}
