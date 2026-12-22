import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SERVER_UPDATE_PROTOCOL, serverChannel, servingName, servingRelease, updateEligibility } from '@goondocks/myco-shared/server-update';
import { compareReleaseVersions } from '../../scripts/release-policy.mjs';
import { versionBinaryPath } from '../../scripts/managed-paths.mjs';
import { placeExecutable } from '../install/place-binary.js';
import { isRunningExecutable } from '../runtime/binary-resolution.js';
import { localHandoff, operatorState } from '../runtime/operator-state.js';
import { runnerProgramVersion } from '../runner/program.js';
import { inspectLocalProgram, localOwner, localProgram } from '../server/local-program.js';
import type { localTarget } from '../server/local-operator.js';
import { getPluginVersion } from '../version.js';
import { DEFAULT_BINARY_UPDATE_DEPS } from './apply-binary.js';
import type { NativeOptions, Snapshot } from './operator-target.js';
import { fetchMycoReleases, ReleaseSourceUnavailable } from './release-resolver.js';
import { downloadProgram, resolve } from './server-release.js';

const retry = 'Run myco server update --target local.';
const { operatorProgram, readAttempt } = operatorState('local');
const newest = (versions: (string | null | undefined)[]) => versions.filter((v): v is string => !!v && v !== 'source')
  .sort((a, b) => compareReleaseVersions(b, a))[0] ?? 'source';

function registeredRelease(home: string, registered?: string, answering?: string) {
  if (!registered) return;
  const slot = path.basename(path.dirname(registered));
  if (registered === operatorProgram(home, slot)) return slot;
  try { return servingName.parse(answering || servingRelease(runnerProgramVersion(registered))); }
  catch (cause) {
    throw new Error(`Cannot run the registered service program ${registered}. Run myco server install --target local to replace it.`, { cause });
  }
}

export function localFloor(home: string, registered: string | undefined, row: Snapshot | null, answering?: string) {
  return newest([localProgram(home)?.release, registeredRelease(home, registered, answering), readAttempt(home)?.release,
    row?.state === 'accepted' ? row.release : null, row?.servingRelease]);
}

async function choose(options: NativeOptions, floor: string, channel: NonNullable<Snapshot['channel']>, down: boolean) {
  const machine = servingRelease(getPluginVersion());
  const binary = options.local.binaryPath ?? process.execPath;
  const slot = operatorProgram(options.mycoHome, floor);
  const available = () => updateEligibility(floor, floor, channel) === 'equal' && fs.existsSync(slot);
  if (floor === 'source' && machine === 'source') return { release: machine, source: binary };
  let releases;
  try { releases = await (options.releases ?? fetchMycoReleases)(); }
  catch (error) {
    if (!(error instanceof ReleaseSourceUnavailable)) throw error;
    const release = newest([available() ? floor : null,
      ['equal', 'newer'].includes(updateEligibility(machine, floor, channel)) ? machine : null]);
    if (release === 'source') {
      throw new Error(`Release source unreachable and no eligible offline program for ${channel} at or above ${floor}. Reconnect.`, { cause: error });
    }
    options.report?.(`Release source unreachable. Using ${release} offline.`);
    return { release, source: machine === release ? binary : slot };
  }
  const refs = resolve(releases, channel);
  if (!refs || !['equal', 'newer'].includes(updateEligibility(refs.targetVersion, floor, channel))) {
    if (down && available()) {
      options.report?.(`No eligible ${channel} release is published. Restarting the installed ${floor}.`);
      return { release: floor, source: slot };
    }
    throw new Error(`No eligible ${channel} release for this platform at or above ${floor}. Check the release source.`);
  }
  if (refs.targetVersion === floor) options.report?.(`No newer fix is published. Restarting ${floor}.`);
  return { release: refs.targetVersion, refs };
}

/** Discovery and execution hold the operator lock separately. Bind the copy to both snapshots. */
export async function localRecovery(options: NativeOptions, target: ReturnType<typeof localTarget>, registered: string | undefined, row: Snapshot | null, answering?: string) {
  const { mycoHome: home, replacement } = options;
  if (!registered && !inspectLocalProgram(home) && row?.state !== 'accepted') {
    if (replacement) throw new Error(`The service is no longer installed. ${retry}`);
    return;
  }
  const floor = localFloor(home, registered, row, answering);
  const channel = serverChannel(floor, row?.configuredChannel ?? null);
  const expected = JSON.stringify({ floor, channel, registered, owner: localOwner(home), pin: localProgram(home),
    request: row && [row.generation, row.id, row.state, row.attempt, row.release, row.protocol], journal: readAttempt(home) });
  const binary = options.binary ?? DEFAULT_BINARY_UPDATE_DEPS;
  if (replacement) {
    const handoff = localHandoff(home, replacement);
    const saved = handoff.read();
    const release = servingRelease(getPluginVersion());
    const program = versionBinaryPath(handoff.root, process.platform, release, handoff.root);
    if (!saved || saved.protocol !== SERVER_UPDATE_PROTOCOL || saved.release !== release || saved.expected !== expected ||
        saved.deployment !== target.deployment || saved.volume !== target.volume || saved.origin !== target.origin ||
        !(options.local.binaryPath ? options.local.binaryPath === program : isRunningExecutable(program)) ||
        saved.digest !== await binary.computeSha256(program)) {
      throw new Error(`The local program, owner, service or update request changed. ${retry}`);
    }
    return;
  }
  const attempt = randomUUID();
  const handoff = localHandoff(home, attempt);
  try {
    const chosen = await choose(options, floor, channel, !answering);
    const { release } = chosen;
    const program = versionBinaryPath(handoff.root, process.platform, release, handoff.root);
    if (chosen.refs) await downloadProgram(handoff.root, chosen.refs, binary);
    else placeExecutable(chosen.source, program);
    if (servingRelease(runnerProgramVersion(program)) !== release) throw new Error(`The staged program does not report ${release}.`);
    handoff.write({ ...target, parent: process.pid, release, digest: await binary.computeSha256(program), protocol: SERVER_UPDATE_PROTOCOL, expected });
    return { program, attempt, replacement: target };
  } catch (error) {
    handoff.clear();
    throw new Error(`${String(error)} ${retry}`, { cause: error });
  }
}
