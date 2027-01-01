import { importHttpCause, countImportCause, importCause, importProgress, importRefusals, MEMBERSHIP_UNAVAILABLE } from './import-feedback.js';
import { memoizedRepositoryName } from '@myco/utils/git.js';
import { defaultMembership } from './default-deployment.js';
import { assertMemberTranscriptDestination, TranscriptDestinationError } from './transcript-routing.js';
/**
 * Bringing a machine's existing agent history to a Deployment (#1148).
 *
 * A member that joins arrives empty. Every harness this machine runs has been
 * writing transcripts all along, and nothing has ever shipped them: hooks
 * capture from the moment they are installed, and the past is only reachable by
 * walking the disk. That walk is what this is.
 *
 * It ships through exactly the path a live turn ships through — the same
 * `transcript.segment` events, the same offsets, the same parse — so it adds no
 * second way for a transcript to become rows. What it adds is the three
 * questions a live turn never has to ask.
 *
 * **Which Project does this belong to?** A store is not project-scoped:
 * `~/.claude/projects/` holds every project on the machine. A hook never faces
 * this because it fires from inside one. So each transcript is attributed to a
 * project root, the root is resolved to a Project through the local registry,
 * and the pass runs once per Project under its own credential header. A machine
 * with three checkouts on one Deployment imports all three; a transcript whose
 * root this Deployment has no binding for is reported, never guessed at.
 *
 * **Is it already there?** Shipping to find out is expensive in the one
 * direction that matters: the bytes are uploaded before the event that
 * references them is admitted, so re-importing what the Deployment holds
 * charges a blob and then loses the event. The plan route answers first.
 *
 * **How much of it?** The Deployment's own bounds, widened by what the caller
 * asked for. The bounds are the Deployment's because a member's disk is not a
 * Deployment's storage budget.
 *
 * The pass is resumable and carries nothing between runs but what the session
 * state already holds: a killed import re-plans and continues from the byte the
 * server acknowledged.
 */
import fs from 'node:fs';
import { conversationStat } from '../utils/conversation-file.js';
import { anotherUntil } from './git-folders.js';
import { transcriptPlacer, type DirectoryMapping } from '../symbionts/transcript-attribution.js';
import { enumerateTranscripts, manifestTranscriptDiscovery } from '../symbionts/transcript-discovery.js';
import type { TranscriptDiscovery } from '../symbionts/manifest-schema.js';
import { HOOK_CONFIG } from '../hooks/hook-config.generated.js';
import { evaluateSessionCaptureRules } from '../hooks/capture-rules.js';
import { readTranscriptMeta } from '../hooks/transcript-meta.js';
import { resolveMycoHome } from '../paths/home.js';
import { unboundedBudget, type HookBudget } from './budget.js';
import { resolveMemberProjectRoot } from './credential.js';
import { sessionEndEvent, sessionStartEvent, type EnvelopeContext } from './envelope.js';
import { deploymentUrl, listRegistryEntries, readRegistryEntryResult, type RegistryEntry } from './registry.js';
import { heldRoutingEntry } from './routing.js';
import { followMovedRepository } from './moved-repository.js';
import { MemberSpool } from './capture-observations.js';
import { legacySessionsToLeaveOut } from './legacy-ledger.js';
import { readSessionState } from './session-state.js';
import { shipTranscriptSegments, transcriptHeadHash, transcriptPointerFor } from './transcript.js';
import { watchingFeatures } from './prefetch.js';
import { importPlan, ServerClient, type FetchLike } from './transport.js';

/** Candidates one plan request carries. The newest this many by modification time are offered; the Deployment applies its own bounds to them. */
export const IMPORT_PLAN_MAX_CANDIDATES = 1000;
/** Files one agent's store is walked for before the walk itself is bounded. Far above any real store, so the trim that decides what is offered is the sorted one. */
export const ENUMERATION_CEILING = 100_000;

/**
 * How recently a transcript may have been written and still be treated as
 * history.
 *
 * An import that takes a file still being written imports a session that has
 * not finished, and says it ended — at the mtime it happened to read. Most of
 * that corrects itself, since `session.end` keeps the later of two instants and
 * the hook ships the real one. What does not correct itself in the meantime is
 * that the session reads as ended: a list of open sessions misses one that is
 * open, and the reads that assemble extraction material take ended sessions,
 * so a half-finished session can be handed to extraction as a complete one.
 *
 * Ten minutes, against the MEMBER's clock rather than the Deployment's. The
 * window and the per-harness cap are the Deployment's bounds and are applied
 * where it can see the whole pass; this one compares a file's mtime to the
 * clock that read it, and a bound of minutes cannot be compared across two
 * clocks that are allowed to differ by five.
 *
 * A session that is open but idle past the floor is imported, and that is the
 * intended trade: it is closed early, and the hook's real end corrects it.
 */
export const IMPORT_ACTIVE_FLOOR_MS = 10 * 60_000;

/** Directories under the member's own home that no discovery root may reach into, whatever a manifest declares. */
const MEMBER_STATE_DIRS = ['spool', 'deployments', 'projects'] as const;

/** What the caller asked for. Every field narrows or widens; none is required. */
export interface ImportOptions {
  windowDays?: number;
  maxPerAgent?: number;
  /** One agent by manifest name, where a caller wants only that harness's history. */
  agent?: string;
  /** One Project id, where a caller wants only that Project's. */
  project?: string;
  /**
   * The Deployment to import into.
   *
   * Required in effect: a machine may hold a membership of more than one, and
   * the registry answers them in the order its filenames hash, so choosing for
   * the caller means importing into whichever Deployment happens to sort first.
   * The join paths pass the Deployment they just joined; the verb resolves the
   * one bound to its own checkout, and refuses rather than guessing when that
   * leaves more than one.
   */
  serverUrl?: string;
  dryRun?: boolean;
  /** Candidates one plan request carries. The Deployment's cap by default; a test lowers it to reach the trim without writing a thousand files. */
  offerLimit?: number;
  /** Recorded working directories mapped onto a bound root, for the directories no checkout on disk still answers for. */
  mappings?: readonly DirectoryMapping[];
  /** Session ids never offered: sessions deleted in a record this import does not read. */
  exclude?: ReadonlySet<string>;
  /**
   * When to stop: no session starts shipping at or past it, and the report ends `deadline`. What was not shipped is
   * offered again by the next import, which the Deployment's plan resumes from the byte it holds.
   */
  until?: number;
}

/** How an import stopped at its `until`. */
export const IMPORT_DEADLINE = 'deadline';

export interface ImportDeps {
  /** How a paced import waits for its next request slot; the default really waits. */
  sleep?: (ms: number) => Promise<void>;
  fetch?: FetchLike;
  /** Requests a minute this import stays under, leaving the rest of the credential's rate budget to the hooks capturing live. Unpaced when absent. */
  pace?: number;
  now?: () => number;
  cwd?: string;
  mycoHome?: string;
  machineId: string;
  progress?: (line: string) => void;
  signal?: AbortSignal;
  /** Each agent's transcript layout, where a caller finds its stores in more than the manifest's own folders. */
  discovery?: TranscriptLayouts;
}

/** An agent's transcript layout under a member home. */
export type TranscriptLayouts = (agent: string, mycoHome: string) => TranscriptDiscovery | undefined;

/** What one agent's store yielded for one Project. Counts rather than a capability table: what a store holds is measured, not declared. */
export interface AgentTally {
  agent: string;
  /** Transcripts on disk for this agent that belong to this Project. */
  found: number;
  imported: number;
  /** Admitted, then gone from the disk before a byte of it could be sent. Never counted as imported: nothing was. */
  vanished: number;
  /** Belonging to this Project but past the offer cap, so never offered. Newest first, so these are the oldest. */
  trimmed: number;
  skipped: Record<string, number>;
}

export interface ProjectReport {
  projectId: string;
  root: string;
  agents: AgentTally[];
  /** Set when the pass stopped before it finished this Project; the class the transport answered. */
  endedBy?: string;
  continued?: boolean;
  notAttempted?: boolean;
  causes?: Record<string, number>;
  stoppedBy?: string;
}

export interface ImportReport {
  projects: ProjectReport[];
  /** Transcripts found on disk whose root no binding on this Deployment names. */
  unbound: number;
  unattributable: number;
  /** Transcripts written too recently to be history, left for the hook capturing them. */
  active: number;
  /** Projects `--project` excluded that this machine holds history for. */
  narrowed?: string[];
  /** Transcripts the agent's capture rules drop from live capture, left out the same way. */
  dropped: number;
  /** Transcripts of sessions the caller excluded. */
  excluded: number;
  /** The recorded directories of the unbound transcripts, with how many each holds. */
  unboundDirectories: Record<string, number>;
  mappable?: number;
  refused?: string;
  /** Why a pass that ended on a retryable answer was not tried again. */
  stoppedBy?: string;
}

export interface Candidate {
  sessionId: string;
  transcriptId: string;
  agent: string;
  filePath: string;
  sizeBytes: number;
  modifiedAt: number;
  headHash: string | null;
  root: string;
}

/** A path inside the member's own state, whatever a manifest says. A store Myco keeps beside its spool is one thing; the spool, the staged blob bytes and the credential registry are never transcripts. */
export function isMemberStatePath(filePath: string, mycoHome: string): boolean {
  const memberRoot = `${mycoHome.replace(/\/+$/, '')}/member/`;
  if (!filePath.startsWith(memberRoot)) return false;
  const rest = filePath.slice(memberRoot.length);
  return MEMBER_STATE_DIRS.some((dir) => rest === dir || rest.startsWith(`${dir}/`));
}

/** Every agent whose manifest says where its transcripts live. Absent for the agents whose plugin posts complete events and leaves nothing to mine. */
function agentsWithStores(only: string | undefined): string[] {
  return Object.keys(HOOK_CONFIG)
    .filter((agent) => manifestTranscriptDiscovery(agent) !== undefined)
    .filter((agent) => only === undefined || agent === only)
    .sort();
}

/** The Project bindings this Deployment holds on this machine, by project root. */
function bindingsFor(serverUrl: string, entries: readonly RegistryEntry[]): Map<string, RegistryEntry> {
  const bound = new Map<string, RegistryEntry>();
  for (const entry of entries) {
    if (deploymentUrl(entry.serverUrl) !== deploymentUrl(serverUrl)) continue;
    if (entry.root === undefined) continue;
    bound.set(entry.root, entry);
  }
  return bound;
}

/** What the walk found, placed and counted. */
export interface CollectedCandidates {
  incomplete?: true;
  candidates: Candidate[];
  found: Record<string, number>;
  unattributable: number;
  unbound: number;
  unboundDirectories: Record<string, number>;
  mappable?: number;
  active: number;
  dropped: number;
  excluded: number;
}

/**
 * The candidate a transcript file makes, or null when it is empty, gone, or
 * written too recently to be history. Written too recently is left for the
 * hook that is capturing it rather than imported and declared over.
 */
export function transcriptCandidate(
  agent: string, sessionId: string, filePath: string, root: string, machineId: string, now: number,
): Candidate | 'active' | null {
  let stat: fs.Stats;
  try { stat = conversationStat(filePath); } catch { return null; }
  if (!stat.isFile() || stat.size === 0) return null;
  if (now - stat.mtimeMs < IMPORT_ACTIVE_FLOOR_MS) return 'active';
  const pointer = transcriptPointerFor(filePath, machineId, undefined, agent);
  if (pointer === null) return null;
  return {
    sessionId, transcriptId: pointer.transcriptId, agent, filePath,
    sizeBytes: stat.size, modifiedAt: Math.trunc(stat.mtimeMs), headHash: transcriptHeadHash(filePath), root,
  };
}

/** Whether live capture would drop this transcript's session: the agent's session rules, read against the transcript's own head. */
export function droppedByCaptureRules(agent: string, filePath: string): boolean {
  const transcriptMeta = readTranscriptMeta(filePath) ?? undefined;
  return evaluateSessionCaptureRules(agent, { transcriptPath: filePath, transcriptMeta }).action === 'drop';
}

/**
 * Every transcript on disk this machine can place, and the counts for what it
 * cannot.
 *
 * Attribution runs here rather than after the plan request, so a candidate is
 * never offered under a Project it does not belong to. A transcript live
 * capture would drop is dropped here too, and a session the caller excludes is
 * never offered.
 */
export function collectCandidates(
  agents: readonly string[], roots: Iterable<string>, machineId: string, mycoHome: string,
  now: number = Date.now(), opts: {
    shouldStop?: () => boolean;
    mappings?: readonly DirectoryMapping[];
    exclude?: ReadonlySet<string>;
    destinationForRoot?: (root: string) => RegistryEntry | undefined;
    repositoryRoots?: Iterable<string>;
    discovery?: TranscriptLayouts;
  } = {},
): CollectedCandidates {
  const untils = new Map<string, number | null>();
  /** Whether a transcript was begun while another repository was in the folder. One continued since still tells of that one. */
  const ofAnother = (root: string, filePath: string): boolean => {
    if (!untils.has(root)) untils.set(root, anotherUntil(root, mycoHome));
    const until = untils.get(root)!;
    if (until === null) return false;
    try {
      const { birthtimeMs, mtimeMs } = conversationStat(filePath);
      return (birthtimeMs > 0 ? Math.min(birthtimeMs, mtimeMs) : mtimeMs) <= until;
    } catch { return true; }
  };
  const place = transcriptPlacer(roots, { mappings: opts.mappings, repositoryRoots: opts.repositoryRoots });
  const out: CollectedCandidates = { candidates: [], found: {}, unattributable: 0, unbound: 0, unboundDirectories: {}, mappable: 0, active: 0, dropped: 0, excluded: 0 };

  const shouldStop = () => {
    if (opts.shouldStop?.()) out.incomplete = true;
    return out.incomplete === true;
  };

  scan: for (const agent of agents) {
    if (shouldStop()) break;
    const discovery = opts.discovery === undefined ? manifestTranscriptDiscovery(agent) : opts.discovery(agent, mycoHome);
    if (discovery === undefined || discovery.liveOnly) continue;
    // Enumerated WHOLE, and trimmed only after the sort. A walk answers in
    // directory order, so a cap applied during it keeps whatever the
    // filesystem listed first — which on a real store is neither the newest
    // nor anything a person could predict.
    for (const discovered of enumerateTranscripts(discovery, ENUMERATION_CEILING, mycoHome, shouldStop)) {
      if (shouldStop()) break scan;
      if (isMemberStatePath(discovered.filePath, mycoHome)) continue;
      const placed = place(agent, discovered.filePath);
      // Three outcomes, three counts. A transcript naming a directory this
      // Deployment holds no Project for is a different thing from one naming
      // nowhere, and only the first is something a person can connect.
      if (placed.kind === 'elsewhere') {
        if (placed.mappable) out.mappable = (out.mappable ?? 0) + 1;
        out.unbound += 1;
        out.unboundDirectories[placed.directory] = (out.unboundDirectories[placed.directory] ?? 0) + 1;
        continue;
      }
      if (placed.kind === 'excluded') { out.dropped += 1; continue; }
      if (placed.kind === 'unknown') { out.unattributable += 1; continue; }
      if (ofAnother(placed.root, discovered.filePath)) continue;
      const destination = opts.destinationForRoot?.(placed.root);
      if (destination !== undefined) {
        try { assertMemberTranscriptDestination(discovered.filePath, destination, mycoHome); }
        catch (error) {
          if (error instanceof TranscriptDestinationError && error.kind === 'mismatch') continue;
          throw error;
        }
      }
      out.found[agent] = (out.found[agent] ?? 0) + 1;
      if (opts.exclude?.has(discovered.sessionId)) { out.excluded += 1; continue; }
      if (droppedByCaptureRules(agent, discovered.filePath)) { out.dropped += 1; continue; }
      const candidate = transcriptCandidate(agent, discovered.sessionId, discovered.filePath, placed.root, machineId, now);
      if (candidate === 'active') { out.active += 1; continue; }
      if (candidate !== null) out.candidates.push(candidate);
    }
  }
  // Newest first: the plan spends the per-agent cap in the order it is
  // offered, so the most recent history is what an import brings.
  out.candidates.sort((a, b) => b.modifiedAt - a.modifiedAt);
  return out;
}

const emptyTally = (agent: string): AgentTally => ({ agent, found: 0, imported: 0, vanished: 0, trimmed: 0, skipped: {} });

const refusedReport = (refused: string): ImportReport =>
  ({ projects: [], unbound: 0, unattributable: 0, active: 0, dropped: 0, excluded: 0, unboundDirectories: {}, refused });

/**
 * Import one machine's history into every Project it can be placed in.
 *
 * Never called from a hook: a walk of every harness's store does not fit a
 * hook's budget, and nothing under `src/hooks/` reaches this module.
 */
export async function runImport(opts: ImportOptions, deps: ImportDeps): Promise<ImportReport> {
  const now = deps.now ?? Date.now;
  const mycoHome = deps.mycoHome ?? resolveMycoHome({ cwd: deps.cwd ?? process.cwd() });
  let tick = (_force = false) => {};
  const observed = observedFetch(deps.fetch ?? globalThis.fetch, { signal: deps.signal, onRequest: () => tick() });
  const fetchImpl = paced(observed.fetch, deps.pace, deps.sleep ?? ((ms) => pause(ms, deps.signal)));

  // A folder may hold another repository since the last hook there: its history is not for the Project it is still connected to.
  const unsettled = new Set(listRegistryEntries(mycoHome).flatMap(({ root }) => followMovedRepository(root, mycoHome, Date.now()) === 'busy' ? [root] : []));
  const entries = listRegistryEntries(mycoHome).filter(({ root }) => !unsettled.has(root));
  if (entries.length === 0) return refusedReport('no Deployment membership on this machine');

  // Which Deployment. Never the first entry: the registry is one file per
  // project root named by `sha256(root)`, so its order is a hash, and picking
  // from it imports into whichever Deployment that hash happened to sort
  // first — a machine joined to two would import nothing for the one it just
  // joined, and report every transcript as belonging to no Project.
  const deployments = [...new Set(entries.map((e) => deploymentUrl(e.serverUrl)))];
  const lookup = readRegistryEntryResult(resolveMemberProjectRoot(deps.cwd), mycoHome);
  if (opts.serverUrl === undefined && lookup.status === 'unavailable') return refusedReport('the explicit Project binding is unavailable; restore its Deployment membership');
  const named = opts.serverUrl ?? (lookup.status === 'present' ? lookup.entry.serverUrl : defaultMembership(mycoHome)?.serverUrl ?? null);
  if (named === null) return refusedReport(`this machine belongs to ${deployments.length} Deployments; name one with --server`);
  const bound = bindingsFor(named, entries);
  if (bound.size === 0) return refusedReport(`no project on this machine is bound to ${named}`);

  const agents = agentsWithStores(opts.agent);
  const exclude = new Set([...(opts.exclude ?? []), ...legacySessionsToLeaveOut(mycoHome, named)]);
  const collected = collectCandidates(agents, bound.keys(), deps.machineId, mycoHome, now(), {
    shouldStop: () => deps.signal?.aborted === true || (opts.until !== undefined && now() >= opts.until),
    mappings: opts.mappings, exclude, repositoryRoots: entries.flatMap((entry) => entry.root === undefined ? [] : [entry.root]), destinationForRoot: (root) => bound.get(root),
    discovery: deps.discovery,
  });
  const { candidates, unattributable, active } = collected;

  const repositoryNames = new Map<string, string>();
  const byProject = new Map<string, Candidate[]>();
  // Projects this machine holds history for that `--project` excluded. Named
  // rather than dropped: "nothing to import" and "you asked for one of three"
  // are different answers.
  const narrowed = new Set<string>();
  let unbound = collected.unbound;
  for (const candidate of candidates) {
    const entry = bound.get(candidate.root);
    // A transcript that names a checkout this Deployment holds no Project for.
    // Counted rather than dropped: it is the difference between "your other
    // project is not connected here" and history vanishing without a word.
    if (entry === undefined) { unbound += 1; continue; }
    if (opts.project !== undefined && entry.projectId !== opts.project) { narrowed.add(entry.projectId); continue; }
    const list = byProject.get(entry.projectId);
    if (list === undefined) byProject.set(entry.projectId, [candidate]); else list.push(candidate);
  }

  const report: ImportReport = {
    ...(collected.incomplete ? { stoppedBy: deps.signal?.aborted ? 'interrupted' : IMPORT_DEADLINE } : {}),
    projects: [], unbound, unattributable, active, dropped: collected.dropped, excluded: collected.excluded,
    unboundDirectories: collected.unboundDirectories, mappable: collected.mappable, ...(narrowed.size > 0 ? { narrowed: [...narrowed].sort() } : {}),
  };
  if (collected.incomplete) {
    for (const entry of bound.values()) if (!byProject.has(entry.projectId)) byProject.set(entry.projectId, []);
  }
  for (const [projectId, forProject] of byProject) {
    if (deps.signal?.aborted) {
      report.projects.push({ projectId, root: '', agents: [], endedBy: 'interrupted', causes: { [importCause('interrupted')]: 1 } });
      break;
    }
    if (opts.until !== undefined && now() >= opts.until) {
      report.projects.push({ projectId, root: '', agents: [], endedBy: IMPORT_DEADLINE });
      break;
    }
    const binding = [...bound.values()].find((e) => e.projectId === projectId);
    if (binding === undefined) continue;
    const entry = heldRoutingEntry(binding, mycoHome);
    if (entry === null) {
      const stoppedBy = importCause(MEMBERSHIP_UNAVAILABLE);
      report.projects.push({ projectId, root: binding.root ?? '', agents: [], endedBy: MEMBERSHIP_UNAVAILABLE, stoppedBy, causes: { [stoppedBy]: 1 } });
      break;
    }
    const tallies = new Map<string, AgentTally>();
    const tally = (agent: string): AgentTally => {
      const held = tallies.get(agent) ?? emptyTally(agent);
      tallies.set(agent, held);
      return held;
    };
    // Counted for THIS Project. A machine-wide figure here reads as this
    // Project's history and is wrong by however much the other Projects hold.
    for (const candidate of forProject) tally(candidate.agent).found += 1;
    const spool = new MemberSpool(entry, { mycoHome, login: entry });
    const client = new ServerClient(entry, watchingFeatures(fetchImpl, { serverUrl: entry.serverUrl, spoolDir: spool.dir, mycoHome, now }), { mycoHome });
    // A session another member captured is theirs to send, and is not offered as this one's.
    const sendable = new Set(spool.sendable(client, forProject.map((candidate) => candidate.sessionId)));
    const mine = forProject.filter((candidate) => {
      if (sendable.has(candidate.sessionId)) return true;
      const { skipped } = tally(candidate.agent);
      skipped[ANOTHER_MEMBER] = (skipped[ANOTHER_MEMBER] ?? 0) + 1;
      return false;
    });

    // Newest first already, so the offer is the newest that fit and the trim
    // is the oldest. Reported per agent: a bound that silently drops the tail
    // is the same defect as an import that silently drops a Project.
    const limit = opts.offerLimit ?? IMPORT_PLAN_MAX_CANDIDATES;
    const offered = mine.slice(0, limit);
    for (const candidate of mine.slice(limit)) tally(candidate.agent).trimmed += 1;

    const causes: Record<string, number> = {};
    let processed = 0;
    tick = importProgress(now, deps.progress, () => `${projectId}: ${processed}/${offered.length} sessions started, ${[...tallies.values()].reduce((n, a) => n + a.imported, 0)} imported`);
    tick();
    if (spool.retired(client)) {
      report.projects.push({ projectId, root: entry.root, agents: [], endedBy: 'retired', continued: true });
      continue;
    }
    const answer = await importPlan(client, {
      windowDays: opts.windowDays,
      maxPerAgent: opts.maxPerAgent,
      candidates: offered.map((c) => ({
        sessionId: c.sessionId, transcriptId: c.transcriptId, agent: c.agent,
        sizeBytes: c.sizeBytes, modifiedAt: c.modifiedAt, headHash: c.headHash,
      })),
    }, unboundedBudget(), spool);

    if (answer.class !== 'acked') {
      const cause = observed.lastCause() ?? (answer.class === 'refused' ? importCause(answer.serverCode ?? answer.code, answer.reason) : importCause(answer.class));
      const endedBy = spool.retireIfMissing(client, answer, now()) ? 'retired' : answer.class;
      report.projects.push({ projectId, root: entry.root, agents: [...tallies.values()], endedBy, continued: answer.class === 'refused', causes: { [cause]: 1 }, stoppedBy: cause });
      if (answer.class === 'refused') continue;
      break;
    }

    const answers = Array.isArray(answer.body.candidates) ? answer.body.candidates as Array<Record<string, unknown>> : [];
    const decisions = new Map(answers.map((a) => [String(a.transcriptId), a]));
    let endedBy: string | undefined;

    for (const candidate of offered) {
      if (deps.signal?.aborted) { endedBy = 'interrupted'; break; }
      processed += 1;
      tick();
      const decision = decisions.get(candidate.transcriptId);
      const held = tally(candidate.agent);
      if (decision === undefined) continue;
      if (decision.take !== 'from') {
        const reason = String(decision.reason ?? 'skipped');
        held.skipped[reason] = (held.skipped[reason] ?? 0) + 1;
        continue;
      }
      if (opts.dryRun === true) { held.imported += 1; continue; }
      if (opts.until !== undefined && now() >= opts.until) { endedBy = IMPORT_DEADLINE; break; }

      const shipped = await shipSession(candidate, Number(decision.fromOffset ?? 0), client, spool, deps.machineId, now, {
        budget: { ...unboundedBudget(), signal: deps.signal },
        repositoryNames, onRefusal: (code, reason) => countImportCause(causes, importCause(code, reason)),
      });
      if (shipped === 'done') { held.imported += 1; continue; }
      // Gone from the disk between the plan that admitted it and the ship that
      // would have read it. Nothing was sent, so it is not imported — and it is
      // not a refusal either, so the pass carries on to the next candidate.
      // Myco writes and prunes some of these stores, so this is ordinary.
      if (shipped === 'absent') { held.vanished += 1; continue; }
      if (shipped === 'replaced' || shipped === 'cut' || shipped === ANOTHER_MEMBER) { held.skipped[shipped] = (held.skipped[shipped] ?? 0) + 1; continue; }
      // A refusal that ends one session ends the pass: the same policy the
      // drain applies, and for the same reason — a Deployment that refuses one
      // write refuses the next for the same cause.
      endedBy = deps.signal?.aborted ? 'interrupted' : shipped;
      if (Object.keys(causes).length === 0) countImportCause(causes, observed.lastCause() ?? importCause(endedBy));
      break;
    }
    report.projects.push({ projectId, root: entry.root ?? '', agents: [...tallies.values()], causes, stoppedBy: endedBy === undefined ? undefined : Object.keys(causes).join('; '), ...(endedBy === undefined ? {} : { endedBy }) });
    tick(true);
    if (endedBy !== undefined && endedBy !== 'retired') break;
  }
  const reached = new Set(report.projects.map((p) => p.projectId));
  for (const [projectId] of byProject) if (!reached.has(projectId)) {
    const entry = [...bound.values()].find((e) => e.projectId === projectId);
    report.projects.push({ projectId, root: entry?.root ?? '', agents: [], notAttempted: true });
  }
  return report;
}

/** How an import passes over a session that names a member other than the one signed in. */
export const ANOTHER_MEMBER = 'another-member';

/**
 * One session: its facts, its bytes from the byte the Deployment named, and the
 * end that closes it. `facts: false` ships the bytes alone, for a caller that
 * sends the session's facts from a record of its own. `replaced`, with none of
 * its bytes sent, when the file no longer reaches past the byte the Deployment
 * named; `cut` when it lost its end after part of it was sent; `another-member` when its sender is not who captured it.
 */
export async function shipSession(
  candidate: Candidate, fromOffset: number, client: ServerClient, spool: MemberSpool, machineId: string, now: () => number,
  opts: { facts?: boolean; repositoryNames?: Map<string, string>; onRefusal?: (code: string, reason?: string) => void; budget?: HookBudget } = {},
): Promise<string> {
  const { sessionId, filePath } = candidate;
  if (!spool.maySend(client, sessionId)) return ANOTHER_MEMBER;
  assertMemberTranscriptDestination(filePath, spool.routing!, spool.mycoHome);
  // Imported events are dated when the work happened, not when it was fetched:
  // the file's modification time is the only instant a member can know without
  // parsing, and parsing is the Deployment's half of transcript-first.
  const at = () => candidate.modifiedAt;
  const ctx: EnvelopeContext = { agent: candidate.agent, sessionId, stage: spool.stagerFor(sessionId), now: at, channel: 'import' };

  const pointer = transcriptPointerFor(filePath, machineId, undefined, candidate.agent);
  if (pointer === null) return 'absent';
  let size: number;
  try { size = conversationStat(filePath).size; } catch { return 'absent'; }
  if (size <= fromOffset) return 'replaced';

  // The session's facts once, not once per run. They are the same two events
  // every time — a deterministic id would collapse them server-side, but they
  // are minted, so a repeat is two more rows in the event log for a session
  // that has not changed. The receipt is the pointer this pass already commits:
  // a session whose transcript is known is a session whose facts were sent.
  const known = opts.facts === false || readSessionState(spool.dir, sessionId).transcript?.transcriptId === pointer.transcriptId;
  const facts = known ? [] : [
    sessionStartEvent(ctx, { startedAt: candidate.modifiedAt, originPath: filePath, projectName: memoizedRepositoryName(candidate.root, opts.repositoryNames) }),
    sessionEndEvent(ctx, { endedAt: candidate.modifiedAt }),
  ];
  // Committed with the pointer so a killed import leaves no receipt for an
  // event it never appended.
  spool.captureAs(client.login).appendAndRecord(sessionId, facts, (state) => {
    state.agent ??= candidate.agent;
    state.transcript = { ...pointer, nextOffset: fromOffset };
  }, now());

  const seen = spool.readRefused().entries.length;
  const budget = opts.budget ?? unboundedBudget();
  const drained = await spool.drainSession(sessionId, client, budget, { now, force: true });
  const refusals = importRefusals(spool.readRefused().entries, seen, sessionId, drained.endedBy);
  for (const refusal of refusals) opts.onRefusal?.(refusal.serverCode ?? refusal.code, refusal.reason);
  if (drained.endedBy === 'retired') return 'retired';
  if (refusals.length > 0) return 'refused';
  if (drained.endedBy !== 'drained') return importEnd(drained.endedBy);

  const result = await shipTranscriptSegments(ctx, spool, client, budget, { now, machineId, headHash: candidate.headHash ?? undefined });
  for (const refusal of importRefusals(spool.readRefused().entries, seen, sessionId, result.endedBy)) opts.onRefusal?.(refusal.serverCode ?? refusal.code, refusal.reason);
  const sent = readSessionState(spool.dir, sessionId).transcript;
  if (result.endedBy === 'done' && sent?.path === filePath && sent.nextOffset < size) return result.shipped === 0 ? 'replaced' : 'cut';
  return importEnd(result.endedBy);
}

/** The longest one wait between passes lasts, whatever the Deployment asks. */
export const IMPORT_RETRY_MAX_WAIT_MS = 60_000;
/** The wait before the first retry when the Deployment names none; each later one doubles, up to the cap. */
export const IMPORT_RETRY_BASE_WAIT_MS = 2_000;
/** Passes an import makes before it reports the retry it could not get past. */
export const IMPORT_MAX_PASSES = 200;

/** The wait before pass `attempt` (1-based) of a retried import. */
export const retryWaitMs = (attempt: number): number =>
  Math.min(IMPORT_RETRY_MAX_WAIT_MS, IMPORT_RETRY_BASE_WAIT_MS * 2 ** Math.min(attempt - 1, 16));

/** Wait `ms` between import passes; a caller that must not wait passes its own. */
export const pause = (ms: number, signal?: AbortSignal): Promise<void> => new Promise<void>((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
  const timer = setTimeout(finish, ms);
  signal?.addEventListener('abort', finish, { once: true });
});

/** The requests a minute an import run by hand stays under: two thirds of a credential's rate budget, the rest left to live capture. */
export const IMPORT_PACE_PER_MINUTE = 200;

/**
 * A fetch that starts at most `perMinute` requests a minute, one at a time,
 * spacing them evenly; `fetch` itself when `perMinute` is absent.
 */
export function paced(fetchImpl: FetchLike, perMinute: number | undefined, sleep: (ms: number) => Promise<void>, now: () => number = Date.now): FetchLike {
  if (perMinute === undefined || perMinute <= 0) return fetchImpl;
  const spacing = 60_000 / perMinute;
  let next = 0;
  return async (input, init) => {
    const at = now();
    if (next > at) await sleep(next - at);
    next = Math.max(now(), next) + spacing;
    return fetchImpl(input, init);
  };
}

/** The longest a step of an import waits out rate limits and unreachable Deployments, in all, before it is recorded as failed. */
export const IMPORT_WAIT_CAP_MS = 30 * 60_000;
/** HTTP statuses waited out however often they come: the rate limit, and a Deployment that asks to be retried. */
const WAIT_STATUSES: ReadonlySet<number> = new Set([429, 503]);

/**
 * What a retryable answer calls for, by the HTTP status it carried: `wait` for
 * a rate limit, a Deployment asking to be retried, or no answer at all (a
 * network fault); `fault` for any other server error and for an answer that
 * began well and was cut short, retried a few times;
 * `fail` for a status no retry changes (a request the Deployment rejects).
 */
export function retryVerdict(status: number | undefined): 'wait' | 'fault' | 'fail' {
  if (status === undefined || WAIT_STATUSES.has(status)) return 'wait';
  return status >= 500 || status < 300 ? 'fault' : 'fail';
}

/** A fetch that records the status of the last response it received, undefined for a request that got none. */
export function observedFetch(fetchImpl: FetchLike, opts: { signal?: AbortSignal; onRequest?: () => void } = {}): { fetch: FetchLike; lastStatus: () => number | undefined; lastCause: () => string | undefined } {
  let last: number | undefined;
  let cause: string | undefined;
  return {
    fetch: async (input, init) => {
      last = undefined;
      cause = undefined;
      try {
        const signal = opts.signal === undefined ? init?.signal : AbortSignal.any([opts.signal, ...(init?.signal ? [init.signal] : [])]);
        const res = await fetchImpl(input, { ...init, signal });
        last = res.status;
        if (res.status !== 200) cause = importHttpCause(res.status, res.headers.has('x-myco-protocol'));
        return res;
      } catch (error) {
        cause = opts.signal?.aborted ? importCause('interrupted')
          : error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')
            ? 'the upload request timed out; check the connection and run the command again'
            : importHttpCause(undefined);
        throw error;
      } finally {
        opts.onRequest?.();
      }
    },
    lastStatus: () => last,
    lastCause: () => cause,
  };
}

/** How an import reads the end of a send: what was too large for the connection is sent again, smaller where it can be cut. */
export const importEnd = <T extends string>(end: T): Exclude<T, 'oversize'> | 'retry' => end === 'oversize' ? 'retry' : end as Exclude<T, 'oversize'>;

/** Whether a pass stopped on an answer that a later pass can get past. */
export const endedOnRetry = (report: ImportReport): boolean => report.projects.some((p) => p.endedBy === 'retry');

/**
 * Run passes until none stops on a retryable answer, waiting between them.
 * Every pass re-plans from what the Deployment holds, so a session a pass
 * finished is not sent again and reads as already held in the next pass's
 * report. A rate limit or an unreachable Deployment is waited out for up to
 * `IMPORT_WAIT_CAP_MS` in all; another server error is retried a few times; a
 * status no retry changes stops at once. The last report is answered, with
 * `stoppedBy` naming why a pass still ended on a retryable answer.
 */
export async function importUntilSettled(
  opts: ImportOptions, deps: ImportDeps & { maxPasses?: number; onRetry?: (attempt: number, waitMs: number) => void },
): Promise<ImportReport> {
  const sleep = deps.sleep ?? ((ms) => pause(ms, deps.signal));
  const maxPasses = deps.maxPasses ?? IMPORT_MAX_PASSES;
  const observed = observedFetch(deps.fetch ?? globalThis.fetch, { signal: deps.signal });
  const pass = () => runImport(opts, { ...deps, fetch: observed.fetch });
  let report = await pass();
  let waited = 0;
  let faults = 0;
  for (let attempt = 1; report.refused === undefined && endedOnRetry(report); attempt++) {
    if (deps.signal?.aborted) return { ...report, stoppedBy: importCause('interrupted') };
    const status = observed.lastStatus();
    const verdict = retryVerdict(status);
    if (verdict === 'fail') return { ...report, stoppedBy: observed.lastCause() ?? importHttpCause(status) };
    if (verdict === 'fault' && ++faults > SERVER_FAULT_RETRIES) return { ...report, stoppedBy: observed.lastCause() ?? importHttpCause(status) };
    const wait = retryWaitMs(verdict === 'fault' ? faults : attempt);
    if (attempt >= maxPasses || waited + wait > IMPORT_WAIT_CAP_MS) return { ...report, stoppedBy: observed.lastCause() ?? importCause('unreachable') };
    deps.progress?.(`${observed.lastCause() ?? importCause('retry')}; trying again in ${Math.round(wait / 1000)} s; safe to stop and run again`);
    deps.onRetry?.(attempt, wait);
    await sleep(wait);
    waited += wait;
    report = await pass();
  }
  return report;
}

/** Tries a step makes after the Deployment answers a server error before the step is recorded as failed. */
export const SERVER_FAULT_RETRIES = 3;

/** Only a complete pass retires its history import obligation. */
export function importCompleted(report: ImportReport): boolean {
  return report.refused === undefined && report.stoppedBy === undefined && report.projects.every(project => project.endedBy === undefined);
}

/** Refusals requiring changed authority, source data or protocol are held for explicit intervention. */
export function importTerminalReason(report: ImportReport): string | null {
  if (report.refused !== undefined) return report.refused;
  const terminal = new Set(['refused', 'unauthorized', 'protocol', 'parked']);
  const project = report.projects.find(project => project.endedBy !== undefined && terminal.has(project.endedBy));
  if (project !== undefined) return project.stoppedBy ?? project.endedBy!;
  return report.stoppedBy !== undefined && terminal.has(report.stoppedBy) ? report.stoppedBy : null;
}

/** Discovery and per-Project passes share the import deadline. */
export function importDeadlineReached(report: ImportReport): boolean {
  return report.stoppedBy === IMPORT_DEADLINE || report.projects.some(project => project.endedBy === IMPORT_DEADLINE);
}
