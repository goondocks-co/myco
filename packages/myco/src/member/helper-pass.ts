import { resumeRetirement } from './project-gone.js';
/**
 * One pass of the member helper over a project (`member/helper.ts`): context and backlog delivery together, then
 * retention. What a detached helper runs, and what a hook that must deliver
 * before it exits runs in its own process (`--ship inline`, or a helper it could not start apart from itself).
 */
import { deliveryEntry, drainEntryBacklog, drainEntryBacklogWith, heldLook, transcriptLook, type DrainEntryBacklogOptions } from './backlog.js';
import { deadlineBudget } from './budget.js';
import { CONTENDED_RETRY_MS } from './constants.js';
import { earliest, type HelperPass } from './helper.js';
import { prefetchContext, watchingFeatures } from './prefetch.js';
import { loginOver } from './refresh.js';
import { environmentTokenId, readDeploymentMembership, type RegistryEntry } from './registry.js';
import { applySpoolRetention } from './retention.js';
import { routingEntry, sameRoutingIdentity, type MemberRoutingIdentity } from './routing.js';
import { MemberSpool } from './spool.js';
import { recoverPluginCapture } from './plugin-capture.js';
import { backfillTranscriptPrompts } from './transcript-prompts.js';
import { ServerClient, type FetchLike } from './transport.js';
import { promptContextLogPrefix } from './context-diagnostics.js';
import { terminalText } from '@myco/utils/terminal-text.js';

type HelperPassDeps = {
  fetch?: FetchLike; now?: () => number;
  /** Full retained-journal migration is deferred while an inline hook owns the pass. */
  migrateLegacy?: boolean;
  /** The membership to deliver under, for a credential the registry does not hold (a sandbox's environment). */
  entry?: RegistryEntry;
};

function buildHelperPass(
  route: MemberRoutingIdentity,
  mycoHome: string,
  deps: HelperPassDeps,
  drain: (entry: RegistryEntry, opts: DrainEntryBacklogOptions) => ReturnType<typeof drainEntryBacklogWith>,
): HelperPass {
  const now = deps.now ?? Date.now;
  return async (deadline, { force }) => {
    if (resumeRetirement(route, mycoHome, deps.entry && environmentTokenId(deps.entry))) return;
    // Roots bound to one Deployment and Project share the same spool.
    const entry = deps.entry ?? routingEntry(route, mycoHome);
    if (entry == null) {
      process.stderr.write(`[myco] helper: this home holds no membership for ${route.serverUrl}/${route.projectId}; nothing to ship\n`);
      return;
    }
    if (!sameRoutingIdentity(entry, route)) throw new Error('Helper membership does not match its destination');
    const spool = new MemberSpool(route, { mycoHome, ...(deps.entry === undefined ? {} : { login: deps.entry }) });
    const budget = deadlineBudget(deadline);
    const asked = spool.shouldDial(now(), force) ? spool.readLatch() : null;
    // Every answer the Deployment gives this pass keeps the features the hooks emit by current.
    const fetchImpl = watchingFeatures(deps.fetch ?? globalThis.fetch, { serverUrl: entry.serverUrl, spoolDir: spool.dir, mycoHome, now });
    // Prompts a harness writes only to its transcript, appended before the drain that delivers them.
    const pluginCapture = recoverPluginCapture(spool, now);
    backfillTranscriptPrompts(spool, now);
    const current = deps.entry === undefined ? await deliveryEntry(entry, { mycoHome, fetch: fetchImpl, now, budget }) : entry;
    const prefetch = async () => spool.shouldDial(now(), force)
      ? prefetchContext({ spool, client: new ServerClient(current, fetchImpl, { mycoHome, credentialSource: deps.entry === undefined ? 'registry' : 'env' }), serverUrl: entry.serverUrl, mycoHome, budget, now, force })
      : null;
    const [contextResult, backlogResult] = await Promise.allSettled([
      prefetch(),
      drain(current, { mycoHome, fetch: fetchImpl, now, budget, force, migrateLegacy: deps.migrateLegacy, inlineGit: deps.migrateLegacy === false, rescan: false, newestFirst: true, credentialSource: deps.entry === undefined ? 'registry' : 'env' }),
    ]);
    if (contextResult.status === 'rejected') process.stderr.write(`${promptContextLogPrefix(route.serverUrl, route.projectId, { memberId: current.memberId })}context prefetch failed: ${terminalText(contextResult.reason instanceof Error ? contextResult.reason.message : String(contextResult.reason))}\n`);
    if (backlogResult.status === 'rejected') throw backlogResult.reason;
    const backlog = backlogResult.value;
    const prefetched = contextResult.status === 'fulfilled' ? contextResult.value : null;
    // Everything delivered but what waits for its next send: the state of sessions delivered long ago may go.
    const waiting = new Set(backlog.sessions.flatMap((s) => (s.transcripts === 'waiting' ? [s.sessionId] : [])));
    const waits = spool.waiting();
    const delivered = backlog.endedBy === 'done' && spool.sessionIds().every(waits)
      && spool.transcriptBacklogIds().every((id) => waiting.has(id) || waits(id));
    applySpoolRetention(spool, now(), { delivered });
    const shipped = backlog.sessions.reduce((n, s) => n + (s.events?.acked ?? 0) + (typeof s.transcripts === 'object' ? s.transcripts.shipped : 0), 0);
    const context = prefetched === null || prefetched.asked === 0 ? '' : `; context ${prefetched.answered} of ${prefetched.asked} served`;
    process.stderr.write(`[myco] helper: pass over ${backlog.sessions.length} session(s), ${shipped} record(s) and segment(s) delivered${force ? ' (past the offline latch)' : ''}${context}, ended by ${backlog.endedBy}\n`);
    // Another process was delivering these sessions, and may have ended before it was done.
    const contendedUntil = backlog.sessions.some((s) => s.events?.skipped === 'lease' || s.transcripts === 'lease') ? now() + CONTENDED_RETRY_MS : undefined;
    // A login that is over delivers nothing until the person signs in, which delivers what waits itself.
    const heldAt = () => {
      const login = deps.entry ?? readDeploymentMembership(route.serverUrl, mycoHome);
      if (login === null || loginOver(login, now())) return undefined;
      return heldLook(spool, now(), asked) ?? (spool.holdsWork() ? contendedUntil : undefined);
    };
    let held = false;
    return {
      more: pluginCapture.more || backlog.endedBy === 'budget' || prefetched?.stoppedBy === 'budget',
      nextLook: () => {
        const at = heldAt();
        held ||= at !== undefined;
        return at ?? earliest(backlog.heldUntil, transcriptLook(spool, now()));
      },
      settled: () => held && !spool.holdsWork() && transcriptLook(spool, now()) === undefined,
    };
  };
}

/** One pass of the helper over a project, ending by `deadline`: the project's backlog delivered, then its retention. */
export function helperPass(route: MemberRoutingIdentity, mycoHome: string, deps: HelperPassDeps = {}): HelperPass {
  return buildHelperPass(route, mycoHome, deps, drainEntryBacklog);
}

/** One pass run inline inside a hook: skips legacy spool migration so hooks do not bundle the migration engine. */
export function inlineHelperPass(route: MemberRoutingIdentity, mycoHome: string, deps: Omit<HelperPassDeps, 'migrateLegacy'> = {}): HelperPass {
  return buildHelperPass(route, mycoHome, { ...deps, migrateLegacy: false }, (entry, opts) => drainEntryBacklogWith(entry, opts));
}
