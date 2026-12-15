import type { ReactNode } from 'react';
import type { StorageAnswer } from '@goondocks/myco-shared/storage-contract';
import { dateTimeWords, dayWords } from '@goondocks/myco-shared/time-words';
import { Card, ErrorState, LoadingState, Progress, Stat } from '../../../design';
import { useSettings } from '../../../hooks/use-settings';
import { useStorage } from '../../../hooks/use-storage';
import { formatCount, formatNumber, formatStorageBytes } from '../../../lib/format';
import { AdminSection, RowCard } from '../AdminFrame';
import { GroupCard } from './AdvancedGroups';
import { groupsOf } from './catalogue';
import { figureWords, kindLabel, UNKNOWN, unknownWords } from './storage-words';

const grownWords = (bytes: number): string => bytes > 0 ? `${formatStorageBytes(bytes)} a day` : bytes < 0 ? `Shrinking by ${formatStorageBytes(-bytes)} a day` : 'None';

/** One share of the space: what it is, how large, and how much of the whole. */
function Share({ label, bytes, of, note }: { label: ReactNode; bytes: number; of: number; note?: string }) {
  const percent = of > 0 ? Math.round(bytes / of * 100) : 0;
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-s4 gap-y-s1 px-s4 py-s3" data-storage-share="">
      <div className="flex min-w-0 flex-[1_1_14rem] flex-col gap-s1">
        <span className="truncate t-body text-ink">{label}</span>
        {note !== undefined && <span className="t-small text-muted">{note}</span>}
      </div>
      <span className="t-small tabular-nums text-ink-2">About {formatStorageBytes(bytes)} · {percent === 0 && bytes > 0 ? 'under 1' : percent}%</span>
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

function Space({ space }: { space: StorageAnswer['space'] }) {
  if (space.state === 'unknown') return <Card><p className="t-small text-muted" data-storage-space="unknown">{UNKNOWN}. {unknownWords(space.reason)}</p></Card>;
  const of = space.kinds.reduce((sum, { bytes }) => sum + bytes, space.uncounted);
  return (
    <>
      <p className="max-w-measure t-small text-muted" data-storage-space="known">
        Estimates, worked out {dateTimeWords(space.measuredAt)} from at most {formatNumber(space.sampleRows)} rows of each table.
      </p>
      <RowCard label="Space by kind of record">
        {space.kinds.map(({ kind, bytes }) => <Share key={kind} label={kindLabel(kind)} bytes={bytes} of={of} />)}
        <Share label="Not counted" bytes={space.uncounted} of={of} note="Spare room in the database, and parts of it the estimate does not cover." />
      </RowCard>
      <h3 className="t-h3 text-ink">By project</h3>
      <RowCard label="Space by project">
        {space.projects.map(({ projectId, name, bytes }) => <Share key={projectId} label={name ?? 'A project no longer here'} bytes={bytes} of={of} />)}
        {space.otherProjects.count > 0 && <Share label={formatCount(space.otherProjects.count, 'other project')} bytes={space.otherProjects.bytes} of={of} />}
        <Share label="No one project" bytes={space.withoutProject} of={of} note="Records the whole server shares." />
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

/** Storage: how full the database is, what limits it, and what holds the space. It only reads; the plan is the one thing set here. */
export function StorageSection() {
  const storage = useStorage();
  if (storage.isPending) return <LoadingState label="Reading how full the database is" />;
  if (storage.data === undefined) return <ErrorState error={storage.error} onRetry={() => void storage.refetch()} />;
  const { size, reusable, limitedBy, limit, growth, limitReachedAt, dailyRows, space, asOf } = storage.data;
  const { bytesPerDay, since } = growth;
  const sizeWords = limit.state === 'known' ? `of ${formatStorageBytes(limit.value)}${limitedBy === 'disk' ? ', the room on its disk' : ''}` : `Limit unknown. ${unknownWords(limit.reason)}`;
  return (
    <>
      <AdminSection id="storage-now" title="How full is the database?">
        <div className="grid gap-s4 md:grid-cols-3">
          <Stat label="Size now" value={figureWords(size, formatStorageBytes)} context={<>
            {size.state === 'unknown' ? unknownWords(size.reason) : sizeWords}
            {size.state === 'known' && limit.state === 'known' && <Progress className="mt-s2" done={size.value} total={limit.value} label="Share of the limit used, in bytes" />}
          </>} />
          <Stat label="Growth" value={figureWords(bytesPerDay, grownWords)}
            context={bytesPerDay.state === 'unknown' ? unknownWords(bytesPerDay.reason) : since === null ? undefined : `Since ${dayWords(since, asOf)}`} />
          <Stat label="Reaches its limit" value={figureWords(limitReachedAt, (at) => at <= asOf ? 'Now' : dayWords(at, asOf))}
            context={limitReachedAt.state === 'unknown' ? unknownWords(limitReachedAt.reason) : 'If it keeps growing at this rate'} />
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
