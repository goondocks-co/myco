/**
 * The member helper's sweep (#1561): kick the helper of every other project this home holds undelivered work for.
 *
 * Helpers are per project, and a project's helper starts only on that project's own hooks. A turn whose delivery was
 * cut short (the machine slept or shut down mid-pass, the network dropped) would otherwise wait for its project's
 * next session, which may never come. Every helper run ends with a sweep, so the next hook anywhere on the machine
 * bounds the wait. A project is kicked only while its own offline latch would let it dial, and at most once per
 * `SWEEP_INTERVAL_MS`: a project held on a refusal is not started again on every hook the machine runs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { kickHelper, type KickOutcome } from './helper.js';
import { listRoutingEntries, routingKey, type MemberRoutingIdentity } from './routing.js';
import { MemberSpool } from './spool.js';
import type { DetachedSpawn } from '../runtime/spawn-detached.js';
import { heldJoinsWait } from './pending.js';
import { autoJoinDir, awaitingProjectDue, JOIN_BUCKET, listAutoJoinStates, needsReportMaintenance } from './auto-join.js';
import { assertMemberPathContained, ensureMemberDir, memberRoot } from './store.js';
import { reviewWaitingMembers } from './waiting-members.js';

/** The least time between two sweeps' kicks of one project. */
export const SWEEP_INTERVAL_MS = 10 * 60_000;
/** Written in a project's spool when a sweep kicks it: the kick's time, as the file's own. */
export const HELPER_SWEPT_FILE = 'helper.swept';

function sweptRecently(dir: string, now: number): boolean {
  try {
    const at = fs.statSync(path.join(dir, HELPER_SWEPT_FILE)).mtimeMs;
    return now - at >= 0 && now - at < SWEEP_INTERVAL_MS;
  } catch {
    return false;
  }
}

function markSwept(dir: string, now: number): void {
  try {
    const file = path.join(dir, HELPER_SWEPT_FILE);
    fs.writeFileSync(file, '', { mode: 0o600 });
    const at = new Date(now);
    fs.utimesSync(file, at, at);
  } catch { /* the mark only spares a second kick */ }
}

/** Count the days of the capture that waits for another member to sign in, at most once per `SWEEP_INTERVAL_MS`. */
function reviewWaits(mycoHome: string, now: number): void {
  const dir = memberRoot(mycoHome);
  if (sweptRecently(dir, now)) return;
  ensureMemberDir(dir, mycoHome);
  markSwept(dir, now);
  try { reviewWaitingMembers(mycoHome, now); }
  catch (error) { process.stderr.write(`[myco] helper: capture waiting for another member could not be reviewed (${error instanceof Error ? error.message : String(error)})\n`); }
}

/** Wake other Project helpers with undelivered capture and the join helper for report maintenance. */
export function kickWaitingProjects(mycoHome: string, self: MemberRoutingIdentity | string, opts: { now?: () => number; spawn?: DetachedSpawn } = {}): Array<{ projectId: string; outcome: KickOutcome }> {
  const now = opts.now ?? Date.now;
  const kicked: Array<{ projectId: string; outcome: KickOutcome }> = [];
  reviewWaits(mycoHome, now());
  const projects = new Map(listRoutingEntries(mycoHome).map((entry) => [routingKey(entry), entry]));
  for (const [key, route] of projects) {
    if (typeof self !== 'string' && key === routingKey(self)) continue;
    const { projectId, serverUrl } = route;
    const spool = new MemberSpool(route, { mycoHome });
    if (!fs.existsSync(spool.dir) || !spool.holdsWork() || !spool.shouldDial(now(), false) || sweptRecently(spool.dir, now())) continue;
    markSwept(spool.dir, now());
    kicked.push({ projectId, outcome: kickHelper({ projectId, serverUrl, mycoHome, reason: 'capture', spawn: opts.spawn, now }) });
  }
  // An active Project's detached helper also wakes the join bucket for report maintenance and folders awaiting their Project.
  const joinDir = autoJoinDir(mycoHome);
  if (typeof self !== 'string' && fs.existsSync(joinDir) && !sweptRecently(joinDir, now())) {
    assertMemberPathContained(joinDir, mycoHome);
    markSwept(joinDir, now());
    if (listAutoJoinStates(mycoHome).some(needsReportMaintenance) || awaitingProjectDue(mycoHome, now())
      || heldJoinsWait({ mycoHome, now: now() })) {
      kicked.push({ projectId: JOIN_BUCKET, outcome: kickHelper({ projectId: JOIN_BUCKET, mycoHome, spawn: opts.spawn, now }) });
    }
  }
  return kicked;
}
