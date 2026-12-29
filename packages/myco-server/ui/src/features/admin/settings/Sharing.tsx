import { useQuery } from '@tanstack/react-query';
import type { SharingAnswer } from '@goondocks/myco-shared/sharing';
import { Card, ErrorState, LoadingState, ReadState } from '../../../design';
import { useIsAdmin } from '../../../hooks/use-me';
import { useSettings } from '../../../hooks/use-settings';
import { fetchJson } from '../../../lib/api';
import { live } from '../../../lib/live';
import { AdminSection } from '../AdminFrame';
import { SharingText } from '../people/SharingText';
import { GroupCard } from './AdvancedGroups';
import { groupsOf } from './catalogue';

const [TERMS] = groupsOf('people');

/** What every machine on this server shares, as a new person is shown it before they join; to an administrator, the server's own terms to edit. */
export function Sharing() {
  const admin = useIsAdmin();
  const sharing = useQuery({ queryKey: ['sharing'], queryFn: ({ signal }) => fetchJson<SharingAnswer>('/api/sharing', signal), ...live<SharingAnswer>('still') });
  const settings = useSettings({ enabled: admin });
  return (
    <AdminSection id={TERMS!.id} title={TERMS!.label} description={TERMS!.note}>
      <Card>
        <ReadState data={sharing.data} pending={sharing.isPending} error={sharing.error} onRetry={() => void sharing.refetch()} label="what this server’s machines share">
          {(answer) => <SharingText {...answer} />}
        </ReadState>
      </Card>
      {admin && (settings.isError ? <ErrorState error={settings.error} onRetry={() => void settings.refetch()} />
        : settings.isPending ? <LoadingState label="Reading this server’s own terms" count={1} />
        : <GroupCard group={TERMS!} rows={new Map(settings.data.leaves.map((row) => [row.leaf, row]))} />)}
    </AdminSection>
  );
}
