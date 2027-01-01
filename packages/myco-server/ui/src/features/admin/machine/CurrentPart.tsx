import { useMutation, useQueryClient } from '@tanstack/react-query';
import { agoWords, dateTimeWords } from '@goondocks/myco-shared/time-words';
import { Button, ErrorState } from '../../../design';
import { useIsAdmin } from '../../../hooks/use-me';
import { useStatus } from '../../../hooks/use-status';
import { postJson } from '../../../lib/api';
import type { RunnerRow } from '../../../lib/wire';
import { AdminSection, RowCard, SettingRow } from '../AdminFrame';
import { claimRelease, countedRunners, releaseAge, type Machine } from '../machines';
import { MachineUpdates } from '../people/MachineUpdates';
import { refreshFleet } from '../runners/refresh-fleet';
import { stopsJobs, updateJobWords } from './words';

const RESULT_WORDS = { updated: 'Updated', no_update: 'Already current', rolled_back: 'Rolled back', refused: 'Update refused', failed: 'Update failed' } as const;

/**
 * How the machine stays current: the release its runner reported and a way to update it, and its own
 * update preferences, which only its member changes.
 */
export function CurrentPart({ claim, runners, viewerId }: { claim: Machine | null; runners: readonly RunnerRow[]; viewerId: string | null }) {
  const signedIn = claim !== null && claim.standing === 'allowed' && claim.machineId !== null;
  const running = countedRunners(runners);
  const release = claimRelease(claim);
  const serving = useStatus().data?.release;
  const own = signedIn && claim.memberId === viewerId;
  if (!signedIn && running.length === 0) return null;
  return (
    <AdminSection id="current" title="How does it stay current?">
      <RowCard label="How does it stay current?">
        {running.map((runner) => <RunnerRelease key={runner.id} runner={runner} serving={serving} channelBelow={own} />)}
        {signedIn && <SettingRow setting="machine-release" label={release === null ? 'Its release is unknown' : `Its Myco is on ${release}`}
          note={release === null ? 'It has not reported the release it runs.' : behindNote(release, serving) ?? undefined} control={<span />} />}
        {signedIn && (own
          ? <SettingRow stacked setting="machine-updates" label="Its updates" note="What it last reported, and a change for it to pick up." control={<MachineUpdates machineId={claim.machineId!} name={claim.name} />} />
          : <SettingRow setting="machine-updates" label="Its updates" note="Whether it updates itself, and from which releases, is for its member to change." control={<span />} />)}
      </RowCard>
    </AdminSection>
  );
}

/** That a release is behind the server's, or null when it is not or cannot be compared. */
const behindNote = (release: string, serving: string | undefined): string | null =>
  (typeof releaseAge([release], serving) === 'object' ? `Older than this server, which runs ${serving}. Run myco update on it.` : null);

/** The release its runner reported, whether a newer one is out, and a way to update it now or have it look for one. The channel is the machine's, named here only where its own update settings are not shown below. */
function RunnerRelease({ runner, serving, channelBelow }: { runner: RunnerRow; serving: string | undefined; channelBelow: boolean }) {
  const admin = useIsAdmin();
  const client = useQueryClient();
  const update = useMutation({ mutationFn: () => postJson(`/api/runners/${encodeURIComponent(runner.id)}/update`, {}), onSuccess: () => refreshFleet(client) });
  const result = runner.lastResult;
  const state = runner.updateState;
  const blocked = runner.blockedVersion;
  const newer = runner.updateAvailable === true;
  const reachable = runner.connected && runner.channel !== null;
  const asks = newer ? `update ${runner.name}` : `check ${runner.name} for an update`;
  const lines = [
    runner.version === null ? null : behindNote(runner.version, serving),
    runner.channel === null ? 'It reported no release channel, so it can’t be updated from here.' : `${channelBelow ? 'It updates by itself' : `It follows the ${runner.channel} releases and updates by itself`} when no job is running.`,
    newer ? `A newer release, ${runner.latestVersion}, is out.` : runner.updateMetadataUnavailable ? 'Whether a newer release is out is unknown.' : null,
    admin && reachable && runner.updateRequest === null ? updateJobWords(runner) : null,
    runner.lastCheckAt === null ? null : `It last checked for an update ${agoWords(runner.lastCheckAt)}.`,
    runner.updateRequest !== null ? `Update requested; ${runner.busy === null ? 'waiting for the machine' : stopsJobs(runner) ? 'it stops its job for a newer release' : 'waiting for its current job to finish'}.` : null,
    state == null ? null : `${state.phase === 'updating' ? 'Updating' : state.phase === 'probation' ? 'Checking the update is healthy' : 'Finishing update cleanup'} since ${dateTimeWords(state.since)}${state.reason ? `: ${state.reason}` : ''}.`,
    result === null ? null : `${RESULT_WORDS[result.result]}${result.fromVersion === result.toVersion ? `: ${result.toVersion},` : ` ${result.fromVersion} → ${result.toVersion}`} ${agoWords(result.at)}${result.reason ? `: ${result.reason}` : ''}.`,
    blocked == null ? null : blocked.until > Date.now()
      ? `Release ${blocked.version} is held back until ${dateTimeWords(blocked.until)}: ${blocked.reason}.`
      : `Release ${blocked.version} was held back until ${dateTimeWords(blocked.until)}; that hold has ended: ${blocked.reason}.`,
  ].filter((line): line is string => line !== null);
  return (
    <SettingRow
      setting="runner-release"
      label={runner.version === null ? `${runner.name} reported no version` : `${runner.name} is on ${runner.version}`}
      note={lines.join(' ')}
      details={update.isError ? <ErrorState error={update.error} onRetry={() => update.mutate()} /> : undefined}
      control={admin && (newer || reachable)
        ? <Button size="sm" disabled={!reachable || runner.updateRequest !== null} pending={update.isPending} onClick={() => update.mutate()}>{blocked != null ? `Clear the hold and ${asks}` : `${asks[0]!.toUpperCase()}${asks.slice(1)} now`}</Button>
        : <span />}
    />
  );
}
