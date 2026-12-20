import { resumeRetirement } from './project-gone.js';
import { captureCredentials } from './capture-credentials.js';
import { withCaptureMask } from './capture-mask.js';
import { recoverPluginCapture } from './plugin-capture.js';
import { rootKeyFor } from './auto-join.js';
/**
 * Each hook resolves its credential, appends capture to the spool and kicks the Project's helper before
 * rendering its response. Prompt recall waits only after capture is durable and delivery has been kicked.
 * The helper delivers the spool, renews credentials and fetches cached session blocks in its own process.
 *
 * A hook that ends a turn or a session and cannot leave the delivery to a helper (`--ship inline`, a sandbox whose
 * process ends with the hook; or a helper that could not be started apart from it, `shipsInline`) runs the helper's
 * pass itself, inside its own budget, before it answers.
 */
import { machinePlanDirs } from './machine-settings.js';
import { isAgentScratchDirectory } from '../utils/temporary-folders.js';
import { hookCwd, readHookInput } from '../hooks/input.js';
import { NO_AGENT } from '../hooks/normalize.js';
import { recordRefusedHook } from './refused-hooks.js';
import type { NormalizedHookInput } from '../hooks/normalize.js';
import { writeHookResponse, type HookResponse } from '../hooks/response.js';
import { resolveHookBudget, type HookBudget } from './budget.js';
import { resolveMycoHome } from '../paths/home.js';
import { parseCredentialFlag, redeemsJoinCode, registryCredential, resolveCredential, resolveMemberProjectRoot, type CredentialRecord, type CredentialSource } from './credential.js';
import { withAsk, type ContextAskRequest } from './context-cache.js';
import { deliveryNotice, withNotice } from './delivery-notice.js';
import { projectGoneNotice, hookTakesNotice, autoJoinHold, connectedToolsNotice, wakeAwaitingProject, wakePendingImports, LEFT_ALONE, type AutoJoinHold } from './auto-join-hook.js';
import { appendPending, appendPendingTurnEnd } from './pending.js';
import { restoreHeldReceiptsForHook } from './held.js';
import { ensureJoinedFromCode } from './join-code.js';
import type { EnvelopeContext, OutboundEvent } from './envelope.js';
import { AGENT_SCRATCH_CAPTURE_NOTICE, assertMemberTranscriptDestination } from './transcript-routing.js';
import { kickHelper, markWork, runHelper, shipsInline, type KickOutcome, type KickReason } from './helper.js';
import { hookDelivered, type HookAppended } from './backlog.js';
import { endGitHead } from './git-facts.js';
import { inlineHelperPass } from './helper-pass.js';
import { refreshableRoot } from './refresh.js';
import { environmentTokenId, readRegistryEntry, REGISTRY_VERSION, type RegistryEntry } from './registry.js';
import { getMachineId } from '../machine-id.js';
import { readSessionState, type SessionState } from './session-state.js';
import { MemberSpool, turnEndIdentity, type SessionEvents, type TurnEndMark } from './spool.js';
import type { FetchLike } from './transport.js';
import type { DetachedSpawn } from '../runtime/spawn-detached.js';
import { transcriptWritesTurnRows } from '../hooks/turn-rows.js';
import { pointerAfterReading, readRewritten, rewritesTranscript, SETTLED_VERSIONS_KEPT, transcriptPointerFor, type RewrittenReading } from './transcript.js';

export interface HookMainOptions {
  /** The declared credential source; read from `--credential` on argv when absent. */
  credential?: CredentialSource | null;
  fetch?: FetchLike;
  argv?: readonly string[];
  now?: () => number;
  /** When the hook's budget clock started; defaults to this process's start. */
  startedAt?: number;
  /** The environment a join code is read from; defaults to this process's. */
  env?: NodeJS.ProcessEnv;
  /** How the member helper is started apart from the hook; defaults to a detached process. */
  helperSpawn?: DetachedSpawn;
}

/** What a hook handler receives once input and credential are in hand. */
export interface HookRun {
  /** The working directory admitted when this hook resolved its membership. */
  cwd: string;
  hookName: string;
  input: NormalizedHookInput;
  sessionId: string;
  agent: string;
  credential: CredentialRecord;
  credentialSource: CredentialSource;
  spool: MemberSpool;
  ctx: EnvelopeContext;
  /** The hook's own time: what reading the transcript and the plan files may spend, and what an inline pass may. */
  budget: HookBudget;
  now: () => number;
  argv: readonly string[];
  /** The environment the harness started the hook with. */
  env: NodeJS.ProcessEnv;
  /** The home this run's membership is held under, resolved from the hook's own directory: every file the run reads or writes for that membership lives here. */
  mycoHome: string;
  /** The extra plan folders the Deployment holds for this machine, read from this run's own home; each reader asks here rather than naming a home. */
  machinePlanDirs: () => string[];
  fetch?: FetchLike;
  /**
   * Set for a run in a repository that is joining a project and has none yet (`auto-join-hook.ts`): its capture goes
   * to the repository's pending spool, nothing is dialled, and nothing keyed to a project is derived.
   */
  pending?: boolean;
}

export interface HookOutcome {
  events: OutboundEvent[];
  /** This hook's capture rules excluded its input, including its transcript. */
  ignored?: true;
  /**
   * The receipts for `events` — the prompt hashes, plan hashes, attachment
   * keys and transcript parsed size that stop them being derived twice.
   * Applied WITH the append, under one hold of the session's buffer lock: a
   * handler that writes a receipt itself makes a crash before the append a
   * permanent loss, because nothing re-derives an event already receipted.
   *
   * The closure runs INSIDE that lock, which `withFileLockSync` takes as a
   * blocking `LOCK_EX` on a fresh fd. It must therefore touch no
   * `…SessionState` helper and nothing else that takes the same lock: a second
   * acquisition from this process blocks on the first and the hook hangs until
   * the harness kills it. Mutate the state object it is handed, and nothing
   * else.
   */
  record?: (state: SessionState) => void;
  response?: HookResponse;
  /** What the member helper is to fetch for the hooks after this one, recorded with the records. */
  ask?: ContextAskRequest;
  /**
   * Capture that depends on what an earlier hook of the session recorded: decided from the session's state under the
   * lock the append holds, so two hooks of one session never decide from the same state. Its events are appended after
   * `events`, its ask replaces `ask`, and its response replaces `response`. Like `record`, it may touch no
   * `…SessionState` helper; it may mutate the state it is handed, which is written with the append.
   */
  claim?: (state: SessionState) => HookClaim;
  /** Extra events derived after the hook's captured records and receipts are committed. */
  optional?: (run: HookRun) => Promise<OptionalHookCapture> | OptionalHookCapture;
  /**
   * This hook ends a turn or the session: the kick dials past the offline latch, and a hook that cannot leave the
   * delivery to a helper runs the pass itself.
   */
  ends?: 'turn-end' | 'session-end';
  /** Optional response work after durable capture, outside the session lock. */
  respond?: (run: HookRun) => Promise<HookClaim & { claim?: (state: SessionState) => HookClaim }>;
  /**
   * A turn's end the Deployment is to learn of from the transcript lane: a turn-end mark (`.<session>.turns`) naming
   * where the session's transcript stood. Appended after the records.
   */
  turnEnd?: Pick<TurnEndMark, 'slot' | 'transcriptId' | 'atSize'>;
  /**
   * Where the session's own transcript stood when this end hook read it: part of the turn it ends, which an inline
   * end delivers before it exits (`hookDelivered`).
   */
  transcriptAt?: Pick<TurnEndMark, 'transcriptId' | 'atSize'>;
  /**
   * How this hook hands the person a delivery notice, for a hook whose answer
   * the harness shows the agent: the response with the notice added to it.
   * Every hook that has one also prints the notice to stderr.
   */
  notice?: (text: string, response: HookResponse) => HookResponse;
}

/** What a hook's `claim` decided under the session's lock. */
export interface HookClaim {
  events: OutboundEvent[];
  ask?: ContextAskRequest;
  response?: HookResponse;
}

export interface OptionalHookCapture {
  events: OutboundEvent[];
  /** Replaces the hook's fallback turn-end mark after a successful optional step. */
  turnEnd?: HookOutcome['turnEnd'];
}

/** Whether the hook command asks its turn's and session's end to deliver in-process (`--ship inline`). */
export function shipsInlineFlag(argv: readonly string[]): boolean {
  const i = argv.indexOf('--ship');
  return i !== -1 && argv[i + 1] === 'inline';
}

/** The harness event name the input carries, when the harness sends one (`hook_event_name`). */
const harnessEventOf = (input: NormalizedHookInput): string | undefined =>
  typeof input.raw.hook_event_name === 'string' ? input.raw.hook_event_name : undefined;

/** Capture the boundary's HEAD in the reported directory and leave status with the event's delivery. */
export function captureEndGit({ cwd, input, budget, now }: HookRun) {
  const named = input.raw.cwd;
  return endGitHead(typeof named === 'string' && named.length > 0 ? named : cwd, budget, now());
}

export async function runMemberHook(
  hookName: string,
  opts: HookMainOptions,
  handle: (run: HookRun) => Promise<HookOutcome> | HookOutcome,
): Promise<void> {
  let symbiont: string | undefined;
  let response: HookResponse = {};
  const pendingFull = (root: string, subject: 'capture' | 'turn end'): void => {
    const notice = `Pending capture for ${root} is full; this hook's ${subject} was not retained.`;
    process.stderr.write(`[myco] member: ${notice}\n`);
    response = withNotice(notice, response);
  };
  try {
    const input = await readHookInput(hookName, opts.now);
    if ('refused' in input) { symbiont = input.agent; return; }
    // A hook command names its harness (`--symbiont`); one that names none, or one no manifest knows, is not guessed at.
    if (input.agent === NO_AGENT) {
      process.stderr.write('[myco] member: hook command must declare --symbiont <harness> — no capture\n');
      recordRefusedHook('no-harness', { mycoHome: resolveMycoHome({ cwd: hookCwd(input) }), now: (opts.now ?? Date.now)(), hook: hookName });
      return;
    }
    symbiont = input.agent;
    const sessionId = input.sessionId;
    if (!sessionId) return;

    const argv = opts.argv ?? process.argv;
    const source = opts.credential === undefined ? parseCredentialFlag(argv) : opts.credential;

    const now = opts.now ?? Date.now;
    const budget = resolveHookBudget(input.agent, hookName, { hookEventName: harnessEventOf(input), startedAt: opts.startedAt });

    // One directory decides the project root and the home its membership is
    // held under, so a pinned project's hooks read the registry that holds it.
    const cwd = hookCwd(input);
    const env = opts.env ?? process.env;
    if (isAgentScratchDirectory(cwd, env)) {
      process.stderr.write(`${AGENT_SCRATCH_CAPTURE_NOTICE}\n`);
      return;
    }
    const mycoHome = resolveMycoHome({ cwd });
    // A command that declares no credential source is refused by the resolve below; it is counted here, where its home is known.
    if (source === null) recordRefusedHook('no-credential', { mycoHome, now: now(), hook: hookName });

    // A sandbox arrives holding a join code and nothing else; this turns it into a
    // registry entry on disk so the resolve below finds a credential like any other
    // run. It sits under the budget: the exchange is a network call the harness will
    // kill this process for outrunning. The root is the one `resolveCredential`
    // reads, so the entry it writes is the entry that resolve looks for. The code is
    // presented, which spends it, only when the declared source reads that entry
    // (`redeemsJoinCode`): a single-use code spent on a hook that then resolves
    // elsewhere is a code gone and a machine that never captures.
    if (redeemsJoinCode(source, env)) {
      await ensureJoinedFromCode({
        env, fetch: opts.fetch as typeof fetch | undefined, root: resolveMemberProjectRoot(cwd), mycoHome, budget,
      });
    }
    let maskFor: ReturnType<typeof captureCredentials>;
    try { maskFor = captureCredentials(mycoHome, env); }
    catch (error) {
      recordRefusedHook('unreadable-credentials', { mycoHome, now: now(), hook: hookName });
      throw error;
    }
    // A repository with no connection of its own joins the default Deployment apart from this hook, which meanwhile
    // spools into the repository's pending spool, or, once left, captures nothing. Either way it is no missed membership.
    const unconnected: { answer: AutoJoinHold | typeof LEFT_ALONE | null } = { answer: null };
    // The join's request and kick, run once this hook's capture is appended, each on its own: neither can lose it.
    const afterCapture: Array<() => void> = [];
    const joinSteps = (): void => {
      for (const step of afterCapture.splice(0)) {
        try { step(); } catch { /* the next hook in the repository asks again */ }
      }
    };
    const notifyRetirement = (root: string): boolean => {
      const notice = projectGoneNotice(root, sessionId, mycoHome, now(), hookTakesNotice(hookName, input.agent));
      if (notice !== null && notice !== LEFT_ALONE) response = withNotice(notice, response);
      if (notice !== null) afterCapture.push(() => wakeAwaitingProject({ mycoHome, now: now(), spawn: opts.helperSpawn }));
      return notice !== null;
    };
    let credential = resolveCredential(source, {
      cwd, env, mycoHome, invokedBy: `hook ${hookName}`,
      claimsUnconnected: (root) => {
        if (notifyRetirement(root)) return true;
        unconnected.answer = autoJoinHold({ root, hookName, agent: input.agent, sessionId, mycoHome, now: now(), env, spawn: opts.helperSpawn, later: (step) => afterCapture.push(step) });
        return unconnected.answer !== null;
      },
    });
    let hold = unconnected.answer === LEFT_ALONE ? null : unconnected.answer;
    if (hold !== null && hold.notice !== null) response = withNotice(hold.notice, response);
    if (credential === null) {
      if (hold?.spool === null) {
        const joined = resolveCredential(source, { cwd, env, mycoHome, invokedBy: `hook ${hookName}` });
        if (joined !== null) { credential = joined; hold = null; }
      }
      if (credential === null) {
        if (hold === null || hold.spool === null) {
          if (hold?.spool === null) pendingFull(hold.repo.root, 'capture');
          joinSteps(); return;
        }
        credential = hold.credential;
      }
    }

    const stopped = (record: CredentialRecord) => resumeRetirement(record, mycoHome, record.source === 'env' ? environmentTokenId(record) : undefined);
    if (!hold && stopped(credential)) {
      if (credential.root) notifyRetirement(credential.root);
      joinSteps(); return;
    }
    const resolved = credential;
    await withCaptureMask(mycoHome, maskFor(resolved.token), env, async () => {
      let credential = resolved;
      const pending = hold;
      const spool = pending?.spool ?? new MemberSpool(credential, { mycoHome });
      if (pending === null && credential.root !== undefined) {
        try { restoreHeldReceiptsForHook(credential.root, sessionId, spool, { mycoHome, now: now() }); }
        catch (err) { process.stderr.write(`[myco] member: held receipts unavailable (${(err as Error).message}) — new capture continues\n`); }
      }
      const ctx: EnvelopeContext = { agent: input.agent, sessionId, stage: spool.stagerFor(sessionId), now };
      const serverUrl = credential.serverUrl;
      const run: HookRun = {
        cwd, hookName, input, sessionId, agent: input.agent, credential, credentialSource: source ?? credential.source, spool, ctx, budget, now, argv, env, mycoHome, fetch: opts.fetch,
        machinePlanDirs: () => machinePlanDirs(serverUrl, mycoHome),
        ...(pending !== null ? { pending: true } : {}),
      };

      if (input.transcriptPath !== undefined) assertMemberTranscriptDestination(input.transcriptPath, credential, mycoHome, rootKeyFor(resolveMemberProjectRoot(cwd), mycoHome));
      if (input.transcriptPath !== undefined) recoverPluginCapture(spool, now, {
        path: input.transcriptPath, route: credential, pendingRootKey: rootKeyFor(resolveMemberProjectRoot(cwd), mycoHome),
      });
      // What an ending hook saw, read before anything else runs: a later version of the file belongs to what came after.
      const ends = input.childId === undefined ? hookName === 'stop' || hookName === 'session-end' : hookName === 'subagent-stop';
      const pointerAt = (state: SessionState, file: string) => input.childId === undefined ? state.transcript : state.siblings[file];
      const read = (): RewrittenReading | undefined => input.transcriptPath === undefined || !rewritesTranscript(input.agent) ? undefined
        : readRewritten(input.transcriptPath, getMachineId(), pointerAt(readSessionState(spool.dir, sessionId), input.transcriptPath), input.agent, ends);
      let reading = ends ? read() : undefined;
      const settledVersion = reading?.digest;
      const outcome = await handle(run);
      response = outcome.response ?? {};
      if (hold !== null && hold.notice !== null) response = withNotice(hold.notice, response);
      let claimed: HookClaim | undefined;
      let transcriptWork = false;
      const transcriptPath = !outcome.ignored && transcriptWritesTurnRows(input.agent) ? input.transcriptPath : undefined;
      if (transcriptPath) reading ??= read();
      let undecided = false;
      // A transcript is remembered at its session's first hook and ships as it grows, so a turn still under way is
      // delivered before it ends and a session whose harness disappears is recovered from what the pointer names.
      const point = (state: SessionState): void => {
        if (!transcriptPath) return;
        const stored = pointerAt(state, transcriptPath);
        if (input.childId === undefined && stored !== undefined && (reading === undefined || stored.path !== transcriptPath)) return;
        const decided = reading === undefined ? transcriptPointerFor(transcriptPath, getMachineId(), stored, input.agent) : pointerAfterReading(reading, stored);
        undecided = decided === undefined;
        const next = decided ?? stored;
        if (next === undefined) return;
        if (settledVersion !== undefined) {
          next.settledVersions = [...(next.settledVersions ?? []).filter((held) => held !== settledVersion), settledVersion].slice(-SETTLED_VERSIONS_KEPT);
        }
        if (input.childId === undefined) state.transcript = next;
        else state.siblings[transcriptPath] = next;
      };
      const ask = (): ContextAskRequest | undefined => claimed?.ask ?? outcome.ask;
      const record = transcriptPath || outcome.events.length > 0 || outcome.record || outcome.ask || outcome.claim || outcome.respond ? (state: SessionState) => {
        state.agent ??= input.agent;
        state.hookAt = now();
        // A session id that hooks again after its end has resumed: its transcript waits on turn ends once more.
        if (hookName !== 'session-end') delete state.endedAt;
        outcome.record?.(state);
        point(state);
        transcriptWork = state.promptBackfill !== undefined;
        const asked = ask();
        if (asked) state.contextAsks = withAsk(state.contextAsks, asked);
      } : undefined;
      const claim = outcome.claim;
      const captured: SessionEvents = claim === undefined ? outcome.events : (state) => {
        claimed = claim(state);
        return [...outcome.events, ...claimed.events];
      };
      // Capture held for a repository still joining lands under the repository's lock: in its pending spool, or in the
      // project's spool once the join has connected it. It is delivered once the repository is connected, by the helper
      // its next hook kicks; until then nothing is dialled and no helper is started.
      let capturedInProject = false;
      const append = (events: SessionEvents, receipt?: (state: SessionState) => void): void => {
        if (pending !== null) {
          const destination = appendPending(pending.repo, sessionId, events, receipt, { mycoHome, now: now() });
          if (destination === 'project') capturedInProject = true;
          if (destination === 'full') pendingFull(pending.repo.root, 'capture');
        }
        else spool.appendAndRecord(sessionId, events, receipt, now());
      };
      let appendedEvents = outcome.events;
      let turnEnd = outcome.turnEnd;
      try {
        append(captured, record);
        // A delivery moved the pointer while this hook read the file: read it again for where the pointer stands now.
        for (let again = 0; undecided && again < REWRITTEN_READS_AGAIN; again += 1) {
          reading = read();
          append([], point);
        }
        appendedEvents = [...outcome.events, ...(claimed?.events ?? [])];
        if (outcome.optional !== undefined) {
          try {
            const extra = await outcome.optional(run);
            if (extra.events.length > 0) append(extra.events);
            appendedEvents = [...appendedEvents, ...extra.events];
            turnEnd = extra.turnEnd;
          } catch (error) {
            process.stderr.write(`[myco] ${hookName} optional capture skipped: ${(error as Error).message}\n`);
          }
        }
        if (turnEnd !== undefined) {
          if (pending !== null) {
            const destination = appendPendingTurnEnd(pending.repo, sessionId, turnEnd, undefined, { mycoHome, now: now() });
            if (destination === 'project') capturedInProject = true;
            if (destination === 'full') pendingFull(pending.repo.root, 'turn end');
          }
          else spool.appendTurnEnd(sessionId, turnEnd, undefined, now());
        }
      } finally {
        joinSteps();
      }
      if (claimed?.response !== undefined) response = hold !== null && hold.notice !== null ? withNotice(hold.notice, claimed.response) : claimed.response;

      // Work for the helper: records appended, context asked for, or a turn's or a session's end to deliver.
      if (capturedInProject && pending !== null) {
        const joined = readRegistryEntry(pending.repo.root, mycoHome);
        if (joined !== null) {
          credential = registryCredential(joined, pending.repo.root);
          run.credential = credential;
        }
      }
      const deliver = async (events: OutboundEvent[]): Promise<void> => {
        if (!(pending === null || (capturedInProject && credential.projectId !== ''))) return;
        const reason: KickReason = outcome.ends ?? 'capture';
        const target = { projectId: credential.projectId, serverUrl: credential.serverUrl, mycoHome, reason };
        // Only a hook declared to read the registry may leave its work to a detached helper. One declared `env` runs in a
        // sandbox, whose processes end with it: its other hooks only append, and its turn's and session's ends deliver
        // in-process. That holds after a join code is redeemed too, though the credential then resolves from the
        // registry: what the command declares says where the hook runs, what it resolves only says what it holds.
        const detachable = source === 'registry';
        const appended: HookAppended = {
          eventIds: events.map((event) => event.envelope.eventId),
          ...(turnEnd !== undefined ? { turnEnd: turnEndIdentity(turnEnd) } : {}),
          ...(outcome.transcriptAt !== undefined ? { transcriptTo: outcome.transcriptAt } : {}),
        };
        if (!detachable || (outcome.ends !== undefined && shipsInlineFlag(argv))) {
          markWork(target);
          if (outcome.ends !== undefined) await shipInline(run, opts, appended);
        } else {
          const kicked: KickOutcome = kickHelper({ ...target, spawn: opts.helperSpawn, now });
          if (outcome.ends !== undefined && shipsInline(kicked)) await shipInline(run, opts, appended);
        }
      };
      if (appendedEvents.length > 0 || ask() !== undefined || outcome.ends !== undefined || outcome.respond !== undefined || transcriptWork) await deliver(appendedEvents);

      if (!pending && stopped(credential)) {
        if (credential.root) notifyRetirement(credential.root);
        return;
      }
      if (pending === null && outcome.respond !== undefined) {
        try {
          const rendered = await outcome.respond(run);
          let decided: HookClaim | undefined;
          const events: SessionEvents = rendered.claim === undefined ? rendered.events : state => {
            decided = rendered.claim!(state);
            return decided.events;
          };
          if (rendered.claim !== undefined || rendered.events.length > 0) append(events, () => {});
          const renderedEvents = decided?.events ?? rendered.events;
          if (renderedEvents.length > 0) await deliver(renderedEvents);
          response = decided?.response ?? rendered.response ?? response;
        } catch (error) {
          process.stderr.write(`[myco] ${hookName} response skipped: ${(error as Error).message}\n`);
        }
      }

      const root = hold === null ? refreshableRoot(credential) : null;
      const notice = root === null ? null : deliveryNotice(readRegistryEntry(root, mycoHome) ?? credential, now());
      if (notice !== null) {
        process.stderr.write(`[myco] ${notice}\n`);
        if (outcome.notice) response = outcome.notice(notice, response);
      }
      if (source === 'registry' && pending === null) wakePendingImports({ mycoHome, now: now(), spawn: opts.helperSpawn });
      const toolsNotice = source === 'registry' ? connectedToolsNotice({ root: resolveMemberProjectRoot(cwd), hookName, agent: input.agent,
        sessionId, mycoHome, now: now(), spawn: opts.helperSpawn }) : null;
      if (toolsNotice !== null) response = withNotice(toolsNotice, response);
    });
  } catch (error) {
    process.stderr.write(`[myco] ${hookName} error: ${(error as Error).message}\n`);
  } finally {
    writeHookResponse(symbiont, hookName, response);
  }
}

/** How often a hook reads a rewritten file again because a delivery moved its pointer; the next hook decides after that. */
const REWRITTEN_READS_AGAIN = 3;

/** How often a hook waiting on another holder of the helper lock looks again. */
const INLINE_WAIT_MS = 100;

/**
 * Run the member helper's pass in this process, within what is left of the hook's budget, and start no helper after
 * it: what a hook does when no helper can outlive it. Its own session's capture is delivered before any context is
 * asked for. A helper already holding the lock (one started inside the harness's Job Object, say) is delivering the
 * same work: the hook waits on it until what this hook appended (`appended`) is delivered, or its budget is spent. A
 * helper clears its marks as a pass begins, not as it ends, so the marks say nothing of whether the work has reached
 * the Deployment; and the rest of the session (a subagent's transcript still growing) is not this hook's to wait on.
 */
async function shipInline(run: HookRun, opts: HookMainOptions, appended: HookAppended): Promise<void> {
  const { projectId, serverUrl } = run.credential;
  const entry = run.credential.source === 'registry' ? undefined : environmentEntry(run.credential, run.mycoHome);
  const pass = inlineHelperPass(run.credential, run.mycoHome, { fetch: opts.fetch, now: run.now, entry });
  for (;;) {
    const left = run.budget.deadline - run.now();
    if (left <= 0) return;
    const result = await runHelper({ projectId, serverUrl, mycoHome: run.mycoHome, pass, now: run.now, deadlineMs: left, lingerMs: 0, noSuccessor: true });
    if (result.endedBy !== 'busy') return;
    if (hookDelivered(run.spool, run.sessionId, appended)) return;
    if (run.budget.deadline - run.now() <= INLINE_WAIT_MS) return;
    await new Promise((resolve) => setTimeout(resolve, INLINE_WAIT_MS));
  }
}

/** A credential from the environment, as the membership a pass delivers under: it rotates nothing and is held nowhere. */
function environmentEntry(credential: CredentialRecord, mycoHome: string): RegistryEntry {
  const at = Date.now();
  return {
    version: REGISTRY_VERSION, projectId: credential.projectId, serverUrl: credential.serverUrl, token: credential.token,
    tokenId: credential.tokenId, expiresAt: credential.expiresAt, root: credential.root ?? mycoHome, machineId: getMachineId(),
    joinedAt: at, updatedAt: at,
  };
}
