/** How far this machine's program may move ahead of the servers its runners work for. */
import { serverCommand, serverTarget, servingRelease } from '@goondocks/myco-shared/server-update';
import type { OperatorTarget } from '@goondocks/myco-shared/github-app-setup';
import { compareReleaseVersions, releaseKey } from '../../scripts/release-policy.mjs';
import { operatorState, type Binding } from '../runtime/operator-state.js';
import { isLiveRunner, listRunnerRecordsResult, readRunnerRecord } from './runner-registry.js';

/** What a server last said of itself on a runner's contact. */
export interface ServedRelease {
  /** Null for a source build and for a server that names no release. */
  release: string | null;
  schema: number | null;
  target?: OperatorTarget;
  /** The oldest release of this program that found this server, as it stands, too old to give it work. */
  tooNew?: string;
}
export type ServedReleases = Record<string, ServedRelease>;
export type ServedBound = ServedRelease & { url: string };

/** Whether this build can place `version` among releases. Another release may have recorded a name it cannot, which bounds nothing. */
const readable = (version: string | null | undefined): version is string => version != null && releaseKey(version) !== null;

/** A contact answer's own account of the server, with what was learned of it kept for as long as it has not changed. */
export function servedRelease(body: Record<string, unknown>, before: ServedRelease | undefined, version: string, takesWork: boolean): ServedRelease {
  const release = typeof body.release === 'string' && readable(body.release) && servingRelease(body.release) !== 'source' ? body.release : null;
  const schema = typeof body.schemaVersion === 'number' ? body.schemaVersion : null;
  const target = serverTarget(body.target);
  // An entry that names neither was learned from a refusal, which says nothing else of the server: it has moved only where it now names that release or a later one.
  const unnamed = before?.release === null && before.schema === null;
  const caughtUp = release !== null && readable(before?.tooNew) && compareReleaseVersions(release, before!.tooNew!) >= 0;
  const unchanged = unnamed ? !caughtUp : before?.release === release && before.schema === schema;
  const known = unchanged ? before!.tooNew : undefined;
  return { release, schema, ...(target === null ? {} : { target }), ...tooNewFor(known, version, takesWork) };
}

/** A release that takes work here proves itself and every older one; one that does not rules out itself and every newer one. */
export function tooNewFor(recorded: string | undefined, version: string, takesWork: boolean): { tooNew?: string } {
  const known = readable(recorded) ? recorded : undefined;
  const older = (left: string, right: string): boolean => compareReleaseVersions(left, right) < 0;
  if (readable(version)) {
    if (!takesWork) return { tooNew: known === undefined || older(version, known) ? version : known };
    if (known !== undefined && !older(version, known)) return {};
  }
  return known === undefined ? {} : { tooNew: known };
}

/** A server its runner has not reached for this long may be gone or long updated, and holds nothing back. */
export const SERVED_RELEASE_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The servers whose release bounds this machine: every one it is registered with and still reaches, and `own`. While a
 * registration cannot be read, any of them may be its server, so each counts.
 */
export function servedBounds(home: string, servers: ServedReleases | undefined, now: number, own?: string): ServedBound[] {
  const bounds = Object.entries(servers ?? {}).flatMap(([url, { release: named, tooNew, ...served }]): ServedBound[] => {
    const release = readable(named) ? named : null;
    return release === null && !readable(tooNew) ? [] : [{ url, ...served, release, ...(readable(tooNew) ? { tooNew } : {}) }];
  });
  if (bounds.length === 0) return bounds;
  const { records, errors } = listRunnerRecordsResult(home);
  return bounds.filter(({ url }) => {
    const record = records.find(record => record.serverUrl === url);
    if (record === undefined) return url === own || errors.length > 0;
    return isLiveRunner(record) && record.removed !== true && now - (record.lastContactAt ?? now) < SERVED_RELEASE_KEPT_MS;
  });
}

const admits = (bound: ServedBound, version: string): boolean => !readable(version)
  || ((bound.release === null || compareReleaseVersions(version, bound.release) <= 0)
    && (bound.tooNew === undefined || compareReleaseVersions(version, bound.tooNew) < 0));

/** The server that holds `version` back, the oldest where several do. */
export function holdingServer(version: string, bounds: readonly ServedBound[]): ServedBound | undefined {
  return bounds.filter(bound => !admits(bound, version)).sort((left, right) =>
    left.release === null || right.release === null ? Number(left.release !== null) - Number(right.release !== null) : compareReleaseVersions(left.release, right.release))[0];
}

/**
 * This machine's hold on the server at `url` where it keeps it up to date: the binding that server gave its operator. A
 * server record or an address alone never says so, and a self-hosted address may since serve another Deployment.
 */
export function keptHere(home: string, url: string): Binding | undefined {
  const deployment = readRunnerRecord(url, home)?.deploymentId;
  return (['cloudflare', 'local'] as const).flatMap(kind => {
    let binding: Binding | null;
    // A binding that cannot be read proves nothing. Every server command that needs it says what is wrong with it.
    try { binding = operatorState(kind).bindingFile.read(home); } catch { return []; }
    if (binding === null) return [];
    return (binding.target === 'local' && deployment !== undefined ? binding.deployment === deployment : binding.origin === new URL(url).origin) ? [binding] : [];
  })[0];
}

/** What a person is told of a release a server holds back: what to do first, then why. */
export function heldReleaseWords(home: string, version: string, held: ServedBound): string {
  const here = keptHere(home, held.url);
  return `Update the server first: run ${serverCommand('update', here?.target ?? held.target ?? null)} on ${here === undefined ? 'the machine that updates it' : 'this machine'}. `
    + `${held.url} ${held.release === null ? `is too old for Myco ${version}` : `runs ${held.release}, so this machine can't take Myco ${version} yet`}.`;
}
