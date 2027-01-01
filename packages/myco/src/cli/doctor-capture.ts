import { count } from '@goondocks/myco-shared/count-words';
import fs from 'node:fs';
import { commandLine } from '@goondocks/myco-shared/shell-command';
import path from 'node:path';
import { TITLING_IDLE_CLOSE_MINUTES_DEFAULT } from '@goondocks/myco-server/contract';
import { TAIL_IDLE_MS } from '@myco/member/backlog.js';
import { HELPER_DEADLINE_MS, HELPER_LINGER_MS } from '@myco/member/helper.js';
import { lossesToldTo } from '@myco/member/capture-loss.js';
import { REFUSED_LOG_FILE } from '@myco/member/spool.js';
import { pathIsAbsent } from '@myco/member/store.js';
import { deploymentUrl, readDeploymentMembership, readRegistryEntryResult } from '@myco/member/registry.js';
import { CaptureLossLedger } from '@myco/member/capture-observations.js';
import { REFUSED_HOOK_KINDS, readRefusedHook, refusedHookAdvice } from '@myco/member/refused-hooks.js';
import { listMissingMembershipsResult, MISSING_MEMBERSHIP_RETENTION_MS } from '@myco/member/no-membership.js';
import { CAPTURE_LOSS_FIELDS, CAPTURE_LOSS_DAYS, CAPTURE_LOSS_DAY_MS } from '@myco/member/capture-loss.js';
import { captureQueue } from '@myco/member/capture-health.js';
import { MemberSpool } from '@myco/member/capture-observations.js';
import { listSpoolDestinationsResult, anyRetirement, routingKey } from '@myco/member/routing.js';
import type { RegistryEntry } from '@myco/member/registry.js';
import { keptCaptureNext } from '@myco/member/project-gone.js';
import { askedAbout, askedAsAnother, attemptDueAt, connectionNotice, listAutoJoinStates } from '@myco/member/auto-join.js';
import { machineAutoJoinLeaves } from '@myco/member/machine-settings.js';
import { observeHeldCapture, PENDING_MAX_RECORDS } from '@myco/member/pending.js';
import { heldCaptureWords, serverHold, type ServerHold } from '@myco/member/server-hold.js';
import { namedSessions, untoldOwnerLines, waitingMemberLines } from '@myco/member/waiting-members.js';
import { observationInstant } from './home-observations.js';
import { dismissedAway } from './member-away.js';
import type { DoctorCheck } from './doctor-member.js';

function keptBytes(dir: string): number {
  let bytes = 0;
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name);
    if (item.isDirectory()) bytes += keptBytes(file);
    else if (item.isFile()) bytes += fs.lstatSync(file).size;
  }
  return bytes;
}

export function retiredCaptureChecks(home: string): DoctorCheck[] {
  const rows: DoctorCheck[] = [];
  for (const route of listSpoolDestinationsResult(home).destinations) {
    try {
      if (!anyRetirement(route, home)) continue;
      const spool = new MemberSpool(route, { mycoHome: home, initialize: false, createReadLocks: false });
      const queue = captureQueue(spool);
      if (queue.readable && queue.sessions === 0 && [...namedSessions(spool).keys()].some(spool.waiting())) continue;
      const sessions = queue.readable ? queue.sessions : 'unknown';
      const purge = commandLine(['myco', 'member', 'leave', '--purge', '--server', route.serverUrl, '--project', route.projectId]);
      rows.push({ name: 'Retired Project', status: 'info', fixable: false,
        detail: `${route.serverUrl} / ${route.projectId}: ${sessions} session(s), ${keptBytes(spool.dir)} bytes kept. You are not in this Project. ${keptCaptureNext(route, home)} To discard it instead, run ${purge}.` });
    } catch (error) {
      rows.push({ name: 'Retired Project', status: 'warn', fixable: false, detail: String(error) });
    }
  }
  return rows;
}

/** Capture that waits for someone else to sign in: nothing the reader has to act on, so it is told and never warned of. What nobody can be told to have captured waits for them to say. */
export function waitingMemberChecks(home: string, now: number): DoctorCheck[] {
  return [...untoldOwnerLines(home).map((detail): DoctorCheck => ({ name: 'Capture of an unknown person', status: 'warn', fixable: false, detail })),
    ...waitingMemberLines(home, now).map((detail): DoctorCheck => ({ name: 'Capture of another person', status: 'info', fixable: false, detail }))];
}

const DOCTOR_TRANSCRIPT_IDLE_MS = TITLING_IDLE_CLOSE_MINUTES_DEFAULT * 60_000;
const UNCONNECTED_FOLDER_PREVIEW_LIMIT = 3;
/** What stands for several held places, each on a line of its own under it. */
const HELD_BELOW = 'Some capture waits on this machine:';
const DELIVERY_GRACE_MS = HELPER_DEADLINE_MS + HELPER_LINGER_MS;

type HeldPlace = { serverUrl: string; hold: ServerHold; nextAt: number };

/** The sessions each Deployment's hold keeps on this machine, one line for a Deployment and its reason. */
class HeldCapture {
  readonly #byReason = new Map<string, HeldPlace & { sessions: number; locations: string[] }>();

  add(held: HeldPlace, sessions: number, location: string): void {
    const key = `${deploymentUrl(held.serverUrl)} ${held.hold}`;
    const same = this.#byReason.get(key);
    this.#byReason.set(key, { ...held, nextAt: Math.min(held.nextAt, same?.nextAt ?? Infinity), sessions: sessions + (same?.sessions ?? 0), locations: [...(same?.locations ?? []), location] });
  }

  words(now: number): string[] {
    return [...this.#byReason.values()].map(held =>
      `${held.sessions} ${held.sessions === 1 ? 'session waits' : 'sessions wait'} on this machine in ${held.locations.join(', ')}: ${heldCaptureWords(held, now)}`);
  }
}

/** Until when held capture is kept, and where it no longer grows: `full` says where. `of` names what is held, where it is several folders'. */
function keptWords(discardAfter: number | null, full: string | null, now: number, of = ''): string | null {
  const until = discardAfter === null ? null : now >= discardAfter
    ? `${of || 'Its'} time ended at ${new Date(discardAfter).toISOString()}: Myco can discard this capture now.`
    : `${of ? `${of} is held` : 'Held'} until ${new Date(discardAfter).toISOString()} unless connected sooner.`;
  return [until, full !== null ? `Nothing new is held ${full}: this machine has the ${PENDING_MAX_RECORDS} events it keeps for a repository waiting to be connected.` : null]
    .filter(line => line !== null).join(' ') || null;
}

interface JoiningRow { root: string; /** Its repository is not in its folder now: told, and nothing the reader has to act on. */ gone: boolean; detail: string; sessions: number; discardAfter: number | null; full: boolean; nextAt: number; /** Why it waits, around what is said of how long it is kept and when it is next tried. */ why: (kept: string | null, nextAt: number) => string }

const sessionsWait = (sessions: number): string => `${sessions} ${sessions === 1 ? 'session waits' : 'sessions wait'} on this machine in`;
const soonest = (rows: readonly JoiningRow[]): number | null => rows.reduce<number | null>((first, { discardAfter }) => discardAfter === null ? first : Math.min(first ?? Infinity, discardAfter), null);

/** What this machine holds for repositories with no Project yet, the first to be discarded first, and what of it could not be read. No drain reaches it. */
export function joiningCapture(home: string, now: number, url?: string): { rows: JoiningRow[]; unreadable: Array<{ dir: string; reason: string }> } {
  const { held, unreadable } = observeHeldCapture(home, url);
  const states = held.length === 0 ? [] : listAutoJoinStates(home).filter(state => !askedAsAnother(state, home));
  const rows = held.flatMap(({ root, serverUrl, away, rootKeys, sessions, discardAfter, full }): JoiningRow[] => {
    const state = states.find(one => deploymentUrl(one.serverUrl) === serverUrl && rootKeys.includes(one.rootKey));
    const leaves = machineAutoJoinLeaves(serverUrl, home);
    // Nobody is told again of a repository they asked never to hear about.
    if (rootKeys.some(rootKey => !askedAbout({ root, rootKey }, leaves, home)) || away !== null && dismissedAway(away, readDeploymentMembership(serverUrl, home)?.memberId, leaves)) return [];
    const binding = readRegistryEntryResult(root, home);
    const absent = pathIsAbsent(root), gone = absent || away !== null;
    const why = (kept: string | null, nextAt: number): string => {
      const held = away !== null && serverHold.has(state?.hold);
      if (gone && !held) return [away === null
        ? 'this folder no longer exists, so nothing sends what it holds. If you put it back, the next agent activity there does.'
        : `${absent ? 'this folder no longer exists' : 'another repository is in this folder now'}. Myco sends what it holds once a Project you are in has ${away}${rootKeys.some(key => (leaves.connectRoots[key] ?? '') !== '') ? ', if that is the one you chose for this folder' : ''}.`, kept].filter(Boolean).join(' ');
      const until = kept ?? 'Capture stays here until the server answers.';
      return binding.status === 'present' ? deploymentUrl(binding.entry.serverUrl) === serverUrl ? 'this repository is connected, and the next agent activity there sends what was held.'
        : `this repository sends to ${binding.entry.serverUrl}, and this was held for ${serverUrl}. ${until}`
        : state === undefined || state.outcome === 'joined' ? `Myco has not asked ${serverUrl} about this repository yet; the next agent activity there does. ${until}`
        : serverHold.has(state.hold) ? heldCaptureWords({ serverUrl, hold: state.hold, nextAt, joining: { kept } }, now)
        : connectionNotice(state, leaves.autoJoinRoots, until)
          ?? `Myco could not connect this repository on ${serverUrl}${state.detail ? `: ${state.detail.replace(/\.$/, '')}` : ''}. Run \`myco member join\` in it to see why. ${until}`;
    };
    const nextAt = state === undefined ? now : attemptDueAt(state, now);
    return [{ root, gone, sessions, discardAfter, full, nextAt, why, detail: `${sessionsWait(sessions)} ${root}: ${why(keptWords(discardAfter, full ? 'there' : null, now), nextAt)}` }];
  });
  return { rows: rows.sort((a, b) => (a.discardAfter ?? Number.MAX_SAFE_INTEGER) - (b.discardAfter ?? Number.MAX_SAFE_INTEGER)), unreadable };
}

/** One line for each reason capture waits, however many folders it holds back. */
function joiningReasons(rows: readonly JoiningRow[], now: number): string[] {
  const reasons = new Map<string, JoiningRow[]>();
  for (const row of rows) {
    const reason = row.why(null, now);
    reasons.set(reason, [...(reasons.get(reason) ?? []), row]);
  }
  return [...reasons.values()].map(same => {
    if (same.length === 1) return same[0]!.detail;
    const examples = same.slice(0, UNCONNECTED_FOLDER_PREVIEW_LIMIT).map(({ root }) => root).join(', ');
    const full = same.filter(one => one.full).length;
    const kept = keptWords(soonest(same), full === 0 ? null : `in ${full} of these folders`, now, 'The oldest of it');
    return `${sessionsWait(same.reduce((sum, { sessions }) => sum + sessions, 0))} ${same.length} folders (${same.length > UNCONNECTED_FOLDER_PREVIEW_LIMIT ? 'such as ' : ''}${examples}). For each: ${same[0]!.why(kept, Math.min(...same.map(({ nextAt }) => nextAt)))}`;
  });
}

/** Machine capture spans retained destinations as well as connected repositories. */
export function captureHealthChecks(home: string, entries: readonly RegistryEntry[], now: number, reachable: ReadonlySet<string>, options: { destinations?: readonly RegistryEntry[]; unavailableRoots?: ReadonlySet<string> } = {}): DoctorCheck[] {
  const listing = options.destinations === undefined ? listSpoolDestinationsResult(home) : { destinations: options.destinations, issues: [] };
  const destinations = new Map([...listing.destinations, ...entries].map(entry => [routingKey(entry), entry]));
  const roots = new Map<string, string[]>();
  for (const entry of entries) roots.set(routingKey(entry), [...(roots.get(routingKey(entry)) ?? []), entry.root]);
  const location = (destination: { serverUrl: string; projectId: string }): string => {
    const paths = roots.get(routingKey(destination));
    return paths?.length === 1 ? paths[0] : paths?.length ? `${destination.projectId} (${paths.length} connected repositories: ${paths.join(', ')})` : destination.projectId;
  };
  let sessions = 0;
  let eventSessions = 0;
  let transcriptSessions = 0;
  let oldest = Infinity;
  let stuck = 0;
  const holds = new HeldCapture();
  let lastDeliveryAt = 0;
  let readable = listing.issues.length === 0;
  let lossesReadable = readable;
  let lastAt = 0;
  let undated = 0;
  const totals = { payloads: 0, plans: 0, records: 0, transcripts: 0, refusals: 0 };
  const locations: string[] = [];
  const drainCommands = new Set<string>();
  const attentionLocations: string[] = [];
  const lossLocations: string[] = [];
  const errors: string[] = listing.issues.map(issue => `${path.join(home, 'member', 'spool', issue.key === 'spool' ? '' : issue.key.startsWith('d-') ? issue.key : `d-${issue.key}`)} (${issue.reason})`);
  const lossErrors: string[] = [...errors];
  for (const destination of destinations.values()) {
    try {
      if (anyRetirement(destination, home)) continue;
      const spool = new MemberSpool(destination, { mycoHome: home, initialize: false, createReadLocks: false });
      const queue = captureQueue(spool, now);
      sessions += queue.sessions;
      eventSessions += queue.events;
      transcriptSessions += queue.transcripts;
      oldest = Math.min(oldest, queue.oldestAt ?? Infinity);
      readable &&= queue.readable;
      lastDeliveryAt = Math.max(lastDeliveryAt, queue.lastDeliveryAt ?? 0);
      const latch = spool.readLatch();
      const hold = queue.sessions > 0 && serverHold.has(latch?.hold) ? latch : null;
      if (hold !== null) holds.add({ serverUrl: destination.serverUrl, hold: hold.hold!, nextAt: hold.nextProbeAt }, queue.sessions, location(destination));
      const stuckHere = hold !== null ? [] : queue.waiting.filter(session =>
        session.events && reachable.has(deploymentUrl(destination.serverUrl)) && now - (session.eventAt ?? now) > DELIVERY_GRACE_MS
        || session.transcripts && now - Math.max(session.transcriptAt ?? now, session.endedAt ?? 0) > (session.endedAt === undefined ? DOCTOR_TRANSCRIPT_IDLE_MS : TAIL_IDLE_MS));
      stuck += stuckHere.length;
      if (queue.sessions > 0 || !queue.readable) locations.push(location(destination));
      if (stuckHere.length > 0 || !queue.readable) {
        attentionLocations.push(location(destination));
        drainCommands.add(roots.get(routingKey(destination))?.some(root => !options.unavailableRoots?.has(root))
          ? '`myco member drain` from an affected repository'
          : `\`myco member drain --server ${destination.serverUrl} --project ${destination.projectId}\``);
      }
      for (const ledger of lossesToldTo(spool.login).map(memberId => new CaptureLossLedger(spool.dir, () => now, memberId))) try {
        const loss = ledger.recent(now);
        for (const field of CAPTURE_LOSS_FIELDS) {
          totals[field] += loss[field];
          undated += loss.undated[field];
        }
        lastAt = Math.max(lastAt, loss.lastAt ?? 0);
        if (CAPTURE_LOSS_FIELDS.some(field => loss[field] > 0 || loss.undated[field] > 0)) lossLocations.push(location(destination));
      } catch (error) {
        lossesReadable = false;
        lossLocations.push(location(destination));
        lossErrors.push(`${ledger.file} (${error instanceof Error ? error.message : String(error)})`);
      }
      const refused = spool.readRefused();
      lossesReadable &&= refused.readable && refused.unreadableLines === 0;
      if (!refused.readable || refused.unreadableLines > 0) lossErrors.push(`${path.join(spool.dir, REFUSED_LOG_FILE)} (${refused.readable ? `${refused.unreadableLines} unreadable lines` : 'unreadable'})`);
      const start = (Math.floor(now / CAPTURE_LOSS_DAY_MS) - CAPTURE_LOSS_DAYS + 1) * CAPTURE_LOSS_DAY_MS;
      const recent = refused.entries.filter(entry => entry.at >= start && entry.at <= now);
      totals.refusals += recent.length;
      if (recent.length > 0) lossLocations.push(location(destination));
      lastAt = Math.max(lastAt, ...recent.map(entry => entry.at));
    } catch (error) {
      readable = lossesReadable = false;
      const errorText = `${location(destination)} (${error instanceof Error ? error.message : String(error)})`;
      errors.push(errorText);
      lossErrors.push(errorText);
    }
  }
  const held = holds.words(now);
  let joiningRows: JoiningRow[] = [];
  if (options.destinations === undefined) {
    try {
      const joining = joiningCapture(home, now);
      joiningRows = joining.rows;
      for (const { dir, reason } of joining.unreadable) { readable = false; errors.push(`${dir} (${reason})`); }
    } catch (error) {
      readable = false;
      errors.push(`capture held for repositories still joining (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  const reasons = [...held, ...joiningReasons(joiningRows, now)];
  held.push(...joiningRows.map(({ detail }) => detail));
  const age = Number.isFinite(oldest) ? `${count(Math.max(0, Math.floor((now - oldest) / 60_000)), 'minute')} ago` : 'unknown';
  const waiting = sessions === 0 && readable ? held.length === 0 ? 'nothing waiting to deliver' : null
    : `${readable ? '' : 'at least '}${sessions} ${sessions === 1 ? 'session' : 'sessions'} waiting (${eventSessions} with events, ${transcriptSessions} with transcripts); oldest activity ${age}${readable ? '' : '; some capture could not be checked'}`;
  const lossLabels = { payloads: 'lost payload', plans: 'lost plan', records: 'damaged record', transcripts: 'unavailable transcript', refusals: 'delivery refusal' };
  const kinds = (Object.keys(totals) as Array<keyof typeof totals>).filter(kind => totals[kind] > 0).map(kind => `${totals[kind]} ${lossLabels[kind]}${totals[kind] === 1 ? '' : 's'}`);
  const refusalWords: string[] = [];
  const refusalAdvice = new Set<string>();
  for (const kind of REFUSED_HOOK_KINDS) {
    try {
      const record = readRefusedHook(kind, home, now, { prune: false, strict: true });
      if (record === null) continue;
      const words = { 'no-harness': 'hooks without a known agent', 'no-credential': 'hooks without sign-in selection', 'unknown-hook': 'unknown capture commands', 'invalid-input': 'hooks with malformed input', 'unreadable-credentials': 'hooks unable to read a credential folder' };
      refusalAdvice.add(refusedHookAdvice(kind, 'For refused capture commands, run `myco member provision --refresh`.'));
      refusalWords.push(`${record.count} ${words[kind]} since ${observationInstant(record.firstAt)}`);
      lastAt = Math.max(lastAt, record.lastAt);
    } catch (error) { lossesReadable = false; lossErrors.push(error instanceof Error ? error.message : String(error)); }
  }
  const misses = listMissingMembershipsResult(home);
  const activeMisses = misses.records.filter(record => now - record.lastAt <= MISSING_MEMBERSHIP_RETENTION_MS);
  const outsideFirst = activeMisses.reduce((first, record) => Math.min(first, record.firstAt), Infinity);
  const outsideLast = activeMisses.reduce((last, record) => Math.max(last, record.lastAt), -Infinity);
  const outsideCount = activeMisses.reduce((sum, record) => sum + record.count, 0);
  const topFolders = [...activeMisses].sort((a, b) => b.count - a.count).slice(0, UNCONNECTED_FOLDER_PREVIEW_LIMIT).map(record => `${record.root} (${record.count})`);
  const outsideNote = `${count(outsideCount, 'request')} outside connected repositories; retained folder records active in the last ${MISSING_MEMBERSHIP_RETENTION_MS / 86400_000} days${activeMisses.length ? `; counts since ${observationInstant(outsideFirst)}; most recent ${observationInstant(outsideLast)}` : ''}${topFolders.length ? `; most requests: ${topFolders.join(', ')}` : ''}${!misses.readable ? '; folder records unavailable' : ''}${misses.unavailableRecords ? `; ${count(misses.unavailableRecords, 'unrecognized folder record')} omitted` : ''}. These are not capture losses; capture starts only in connected repositories.`;
  const lossWords = `${kinds.length ? kinds.join(', ') : 'no recorded losses or delivery refusals'} in the last ${CAPTURE_LOSS_DAYS} UTC days (including today)${refusalWords.length ? `; ${refusalWords.join('; ')}` : ''}${lastAt ? `; most recent ${observationInstant(lastAt)}` : ''}${lossesReadable ? '' : `; could not read ${lossErrors.join('; ')}`}`;
  const historical = totals.payloads + totals.plans + totals.records > 0;
  const advice = [
    ...(historical ? [`Recorded history cannot be repaired by a command; these counts clear after ${CAPTURE_LOSS_DAYS} UTC days.`] : []),
    ...(kinds.length ? ['Inspect `myco logs` from a connected repository; `myco doctor --all` lists destinations and local log files.'] : []),
    ...(totals.transcripts > 0 ? ['Check transcript file access; readable bytes can be delivered on a later pass.'] : []),
    ...refusalAdvice,
    ...(!lossesReadable ? ['Review the loss records named by `myco doctor --all`; delivery continues if accounting fails.'] : []),
  ].join(' ');
  const drain = drainCommands.size ? ` Run ${[...drainCommands].join('; ')}.` : '';
  const progress = sessions > 0 ? `${sessions} ${sessions === 1 ? 'session' : 'sessions'} in progress${lastDeliveryAt ? `; last delivery ${observationInstant(lastDeliveryAt)}` : ''}. Capture continues on agent activity.` : 'nothing waiting to deliver.';
  return [
    { name: 'Capture waiting', status: stuck > 0 || held.length > joiningRows.filter(({ gone }) => gone).length || !readable ? 'warn' : held.length > 0 ? 'info' : 'ok', fixable: false,
      ...(held.length > 1 ? { lines: { short: reasons, all: held } } : {}),
      detail: `${[...(waiting === null ? [] : [`${waiting}.`]), ...(held.length > 1 ? [HELD_BELOW] : held)].join(' ')}${locations.length ? ` Repositories or Projects: ${locations.join(', ')}.` : ''}${errors.length ? ` ${errors.join('; ')}.` : ''}${drain}`,
      summary: [...(held.length > 1 ? [HELD_BELOW] : held), ...(held.length > 0 && readable && stuck === 0 ? [] : [!readable ? `${waiting}. Capture could not be checked in ${attentionLocations.join(', ')}.${errors.length ? ` ${errors.join('; ')}.` : ''}${drain}` : stuck > 0 ? `${stuck} ${stuck === 1 ? 'session needs' : 'sessions need'} delivery in ${attentionLocations.join(', ')}.${drain}` : progress])].join(' ') },
    { name: 'Unconnected folders', status: 'info', fixable: false, detailOnly: true, detail: outsideNote },
    { name: 'Capture losses', status: kinds.length || refusalWords.length || !lossesReadable ? 'warn' : 'ok', fixable: false,
      detail: `${lossWords}.${undated ? ` Historical note: ${undated} earlier losses have no dates; they do not indicate a current problem.` : ''}${lossLocations.length ? ` Affected repositories or Projects: ${[...new Set(lossLocations)].join(', ')}.` : ''} Refusal counts use the retained delivery log; one delivery may also have a recorded payload loss. Local logs: ${home}/logs/helper.log and each destination's refused.jsonl.${lossErrors.length ? ` ${lossErrors.join('; ')}.` : ''} ${advice}`.trim(),
      summary: `${lossWords}.${advice ? ` ${advice}` : ''}` },
  ];
}
