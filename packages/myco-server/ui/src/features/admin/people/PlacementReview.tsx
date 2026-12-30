/** Settings › People and machines › Who is in which project: what Myco placed, what it couldn't match, and saying it is reviewed. */
import { useState } from 'react';
import { membershipUpgradeSource } from '@goondocks/myco-shared/vocabulary';
import { agoWords } from '@goondocks/myco-shared/time-words';
import { ActionLink, Breadcrumbs, Button, Card, Disclosure, EmptyState, ErrorState, LoadingState, ReadState, ShowMore } from '../../../design';
import { refusalText, useAccessActions, useManagedMembers } from '../../../hooks/use-access';
import { usePaged } from '../../../hooks/use-paged';
import { machinePath, MACHINES_ADDRESS, PEOPLE_SETTINGS_PATH, PLAN_SUFFIX, projectPath, SESSIONS_SUFFIX, SETTINGS_PATH, SPORE_SUFFIX } from '../../../routes/nav';
import { placedWords, placementDetail } from '../../signals/words';
import { count } from '../../today/words';
import { AdminPage, AdminSection, ListRow, RowCard } from '../AdminFrame';
import { peopleOf, useMemberNames } from '../members';
import type { MembershipRow, PlacementAnswer, PlacementSource, UnresolvedRow } from '../wire';
import { AddToProjectDialog, type AddTarget } from './AddToProjectDialog';
import { usePersonName } from './PeoplePage';
import { ProjectRows } from './PersonProjects';
import { isPlaced, SOURCE_WORDS, usePlacement } from './placement';

type OnAdd = (target: AddTarget) => void;

export function PlacementReview() {
  const placement = usePlacement();
  const [adding, setAdding] = useState<AddTarget | null>(null);
  return (
    <AdminPage name="placement-review" scope="server" title="Who is in which project" lede="A member sees only the projects they are in, and an admin sees them all. Check who is in each, and add anyone who is missing.">
      <Breadcrumbs items={[{ label: 'Settings', to: SETTINGS_PATH }, { label: 'People and machines', to: PEOPLE_SETTINGS_PATH }]} />
      <ReadState data={placement.data} pending={placement.isPending} error={placement.error} onRetry={() => void placement.refetch()} label="who is in which project">
        {(answer) => !isPlaced(answer)
          ? <Card><EmptyState title="Myco hasn’t placed people in projects on this server yet." className="py-0" /></Card>
          : <>
            {answer.phase === 'complete' && <Outcome answer={answer} />}
            <InNoProject onAdd={setAdding} />
            <Placed onAdd={setAdding} />
            {answer.unresolved > 0 && <Unmatched answer={answer} onAdd={setAdding} />}
          </>}
      </ReadState>
      <AddToProjectDialog target={adding} onClose={() => setAdding(null)} />
    </AdminPage>
  );
}

/** What the placement did in one card, with Dismiss until an admin has said it is reviewed, and who said so after. */
function Outcome({ answer }: { answer: PlacementAnswer }) {
  const dismiss = useAccessActions().dismissPlacement;
  const nameOf = useMemberNames();
  const by = nameOf(answer.dismissedBy);
  return (
    <Card className="flex flex-col gap-s2" data-placement="">
      <p className="t-body font-medium text-ink">{placedWords(answer)}</p>
      <p className="max-w-measure t-small text-muted">{placementDetail(answer)}</p>
      {answer.dismissedAt === null
        ? <Button className="w-fit" pending={dismiss.isPending} onClick={() => dismiss.mutate(answer.generation)}>Dismiss</Button>
        : <p className="t-small text-muted">Dismissed {agoWords(answer.dismissedAt, Date.now())}{by === null ? '' : ` by ${by}`}</p>}
      {dismiss.error !== null && <p role="alert" className="t-small text-bad">{refusalText(dismiss.error)}</p>}
    </Card>
  );
}

const AddThem = ({ memberId, onAdd }: { memberId: string; onAdd: OnAdd }) => <Button onClick={() => onAdd({ memberId })}>Add to a project</Button>;

/** Everyone who can sign in and is in no project. */
function InNoProject({ onAdd }: { onAdd: OnAdd }) {
  const members = useManagedMembers();
  const nameOf = usePersonName();
  return (
    <AdminSection id="no-project" title="People in no project" description="A member here sees no project until you add them to one.">
      <ReadState data={members.data} pending={members.isPending} error={members.error} onRetry={() => void members.refetch()} label="the people">
        {(answer) => {
          const alone = peopleOf(answer.members).filter((member) => member.revokedAt === null && member.projects === 0);
          return alone.length === 0 ? <Card><EmptyState title="Everyone is in a project." className="py-0" /></Card> : (
            <RowCard label="People in no project">
              {alone.map((member) => <ListRow key={member.id} name={nameOf(member)} line="In no project"><AddThem memberId={member.id} onAdd={onAdd} /></ListRow>)}
            </RowCard>
          );
        }}
      </ReadState>
    </AdminSection>
  );
}

/** Each person with the projects they are in, page by page. */
function Placed({ onAdd }: { onAdd: OnAdd }) {
  const placed = usePaged<MembershipRow>(['memberships', 'all'], '/api/memberships?limit=50', { freshness: 'still', rowKey: (row) => `${row.memberId}:${row.projectId}` });
  const nameOf = useMemberNames();
  const people = new Map<string, MembershipRow[]>();
  for (const row of placed.rows) people.set(row.memberId, [...(people.get(row.memberId) ?? []), row]);
  return (
    <AdminSection id="placed" title="Who is in which project">
      {placed.error !== null && <ErrorState error={placed.error} onRetry={placed.retry} />}
      {placed.isPending ? <LoadingState label="Reading who is in which project" count={3} /> : placed.error === null && people.size === 0
        ? <Card><EmptyState title="Nobody is in a project yet." className="py-0" /></Card> : people.size > 0 && (
          <RowCard label="Who is in which project">
            {[...people].map(([memberId, rows]) => {
              const name = nameOf(memberId) ?? 'A teammate';
              const removed = rows[0]!.memberRevokedAt !== null;
              return (
                <ListRow key={memberId} name={<>{name}{removed && <span className="t-small font-normal text-muted"> · removed from this server</span>}</>} line={<ProjectRows rows={rows} label={`${name}: projects`} />}>
                  {!removed && <AddThem memberId={memberId} onAdd={onAdd} />}
                </ListRow>
              );
            })}
          </RowCard>
        )}
      {(placed.hasMore || placed.isFetchingMore) && <ShowMore shown={placed.rows.length} noun="places" hasMore={placed.hasMore} pending={placed.isFetchingMore} onMore={placed.more} />}
    </AdminSection>
  );
}

/** What could not be ended leads to where it is ended by hand. */
const ENDED_AT: Partial<Record<PlacementSource, { label: string; to: string }>> = {
  member_credentials: { label: 'See the machines', to: MACHINES_ADDRESS },
  enrollment_authorities: { label: 'See the invitations', to: `${PEOPLE_SETTINGS_PATH}#invitations` },
};

/** The records whose person Myco could not tell, one kind after another. */
function Unmatched({ answer, onAdd }: { answer: PlacementAnswer; onAdd: OnAdd }) {
  return (
    <AdminSection id="unmatched" title="Records Myco couldn’t match" description="Myco couldn’t tell whose these are, so nobody was placed by them. Nothing in them is lost.">
      <RowCard label="Records Myco couldn’t match">
        {membershipUpgradeSource.values.filter((source) => (answer.unresolvedBySource[source] ?? 0) > 0).map((source) => {
          const { heading } = SOURCE_WORDS[source], held = answer.unresolvedBySource[source]!, ended = ENDED_AT[source];
          return ended === undefined
            ? <div key={source} className="px-s4 py-s3"><Disclosure summary={`${heading} (${held.toLocaleString()})`}><Records key={answer.generation} source={source} onAdd={onAdd} /></Disclosure></div>
            : <ListRow key={source} name={heading} line={count(held, 'record')}><ActionLink to={ended.to}>{ended.label}</ActionLink></ListRow>;
        })}
      </RowCard>
    </AdminSection>
  );
}

/** The kinds of record that belong to a project, and where each has its page. */
const PAGE_OF: Partial<Record<PlacementSource, string>> = { sessions: SESSIONS_SUFFIX, spores: SPORE_SUFFIX, plans: PLAN_SUFFIX };

/** What one record reads as, and its page where it has one. */
function recordWords(source: PlacementSource, { key, projectId, projectName }: UnresolvedRow): { name: string; to: string | null } {
  const { one } = SOURCE_WORDS[source], suffix = PAGE_OF[source];
  if (suffix !== undefined) return { name: `${one} in ${projectName ?? 'a project'}`, to: projectId === null ? null : projectPath(projectId, `${suffix}/${encodeURIComponent(key.at(-1)!)}`) };
  return source === 'machine_settings' ? { name: one, to: machinePath(key[0]!) } : { name: key[0]!, to: null };
}

function Records({ source, onAdd }: { source: PlacementSource; onAdd: OnAdd }) {
  const records = usePaged<UnresolvedRow>(['placement', 'unresolved', source], `/api/placement/unresolved?limit=20&source=${source}`, { freshness: 'still', rowKey: (row) => JSON.stringify(row.key) });
  if (records.isPending) return <LoadingState label="Reading the records" count={2} />;
  if (records.error !== null && records.rows.length === 0) return <ErrorState error={records.error} onRetry={records.retry} />;
  return (
    <>
      <ul aria-label={SOURCE_WORDS[source].heading} className="flex flex-col divide-y divide-line">
        {records.rows.map((row) => {
          const { name, to } = recordWords(source, row);
          return (
            <li key={JSON.stringify(row.key)} className="flex flex-wrap items-center justify-between gap-s3 py-s2">
              <span className="min-w-0 t-small text-ink-2 break-words">{name}</span>
              <span className="flex flex-wrap items-center gap-s3">
                {to !== null && <ActionLink to={to}>Open</ActionLink>}
                <Button size="sm" onClick={() => onAdd({ projectId: row.projectId ?? undefined })}>Add someone</Button>
              </span>
            </li>
          );
        })}
      </ul>
      {(records.hasMore || records.isFetchingMore) && <ShowMore shown={records.rows.length} noun="records" hasMore={records.hasMore} pending={records.isFetchingMore} onMore={records.more} />}
    </>
  );
}
