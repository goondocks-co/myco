/**
 * What one run may do through its own tools, over the domain functions that read and write it.
 *
 * Each entry takes the one run a call was decided for and answers that operation alone. The Project, the run, the
 * credential and the agent it writes as are fixed here, as are the session, turns and slice its dispatch recorded, so a
 * handler chooses none of them and holds no store to reach another with.
 */
import { SessionDocument } from '../content/session-pages.js';
import { singleTurnMaterial } from '../content/single-turn-material.js';
import { documentTurn } from '../content/turn-material.js';
import { SPORE_READ_STATE_PREFIX } from '../constants.js';
import { markTurnPartial, beginTurnSourceRead, recordTurnSourceRead, turnSourceState } from '../db/learning/turn-reads.js';
import { assignmentOf } from '../db/run-context.js';
import { commitAttributedWrite } from '../db/runs/attribution.js';
import type { HeldEvidence } from '../db/runs/credential-runs.js';
import { getRun, recordMaterialRead, sessionNamedByRun } from '../db/runs/lifecycle.js';
import { mapSourcePinOfRun, repositoryPinOfRun } from '../db/runs/preparation.js';
import { recordServedPrompts } from '../db/runs/served.js';
import { getState, mutateState } from '../db/runs/state.js';
import { heldTitleMaterial, rememberTitleMaterial } from '../db/runs/title-material.js';
import { storeSessionTitle } from '../db/session-titles.js';
import { assertSessionMaterialReady } from '../db/sessions/material.js';
import { listSupersededSporeIds, listSupersedingSporeIds } from '../db/spores/edges.js';
import { getSpore } from '../db/spores/records.js';
import { isRunCall, runAllowlist } from '../mcp/run-allowlist.js';
import { readCanopyMap } from '../read/canopy.js';
import {
  sessions_getSession as getSession, sessions_listSessionSummaries as listSessionSummaries, sessions_sessionCounts as sessionCounts,
} from '../read/catalog/sessions.js';
import { documentCounters } from '../read/document-catalog.js';
import type { ProjectKey } from '../read/scope.js';
import type { ServerEnv } from './adapters.js';
import { mapInputUnchanged, readMapSettings, writeCanopyMap } from './canopy.js';
import { assignedCards, completeLearning, type LearningAssignment } from './learning-sessions.js';
import type { CardAssignment } from './learning-stages.js';
import type { MaterialRead } from './material-pages.js';
import { resolveAssignedPlan } from './plan-curation.js';
import { readWindowFor } from './read-window.js';
import type { RunAccount } from './run-account.js';
import { recordReport } from './run-postconditions.js';
import { sessionQuietBefore } from './session-quiet.js';
import { answerSporeCuration } from './spore-curation.js';
import { listSporePage } from './spores.js';
import { taskTools } from './task-catalogue.js';
import { titlingParamsOf } from './titling-params.js';
import { CARD_TOOL, LEARNING_TOOL, MAP_WRITE_TOOL, TITLE_WRITE_TOOL, type RunTool } from './tool-catalogue.js';
import { cardsWrittenStatement, runCardsRemaining, writeRunCards } from './turn-cards.js';
import type { TurnSourceRead } from './turn-source.js';

/** One call a run was admitted to make: the run as its decision read it, over a store that writes only while that attempt and its work hold. */
export interface HeldRunCall {
  env: ServerEnv;
  key: ProjectKey;
  run: Readonly<HeldEvidence>;
  tokenId: string;
  now: number;
  account: RunAccount;
}

/** What says which pages and sources an attempt was served: its run's context, under the credential it runs with. */
export interface RunMaterial { readonly runContext: string | null; readonly tokenId: string }
const materialOf = ({ run: { runContext }, tokenId }: HeldRunCall): RunMaterial => ({ runContext, tokenId });

/** The material an attempt reads page by page, and the credit a served page earns it. */
const pagedMaterial = (call: HeldRunCall) => ({
  ...materialOf(call),
  credit: (read: Omit<MaterialRead, 'tokenId'>) => recordMaterialRead(call.env.db, call.key.projectId, call.run.id, { tokenId: call.tokenId, ...read }),
});
export type PagedMaterial = ReturnType<typeof pagedMaterial>;

/** One turn of the run's own session, read from its stored source a part at a time. */
function turnSource(call: HeldRunCall, tool: RunTool, session: string, turn: string) {
  const { env, key: { projectId: project }, run, tokenId: token } = call;
  const at = { project, session, turn };
  const held = { run: run.id, token };
  return {
    ...materialOf(call), tool, turn,
    /** Whether this run may close what it reads for: a dry run keeps its reads and writes nothing. */
    mayWrite: isRunCall(runAllowlist(taskTools(run.task), { dryRun: run.dryRun === 1 }), tool, tool === CARD_TOOL ? 'write' : 'complete'),
    state: () => turnSourceState(env.db, project, session, turn),
    async open() {
      const document = await SessionDocument.open(env, project, session);
      return document && {
        page: (from: number, limit: number) => document.ownerPages(turn, from, limit),
        assertBody: document.assertBodyAvailable.bind(document),
        bodyWindow: document.bodyWindow.bind(document),
      };
    },
    begin: (hash: string) => beginTurnSourceRead(env.db, { ...at, ...held, hash }),
    partial: (hash: string, reason: string) => markTurnPartial(env.db, { ...at, ...held, hash, reason }),
    credit: (receipt: Omit<TurnSourceRead, 'tokenId'>, previous: TurnSourceRead | null) =>
      recordTurnSourceRead(env.db, { ...at, run: run.id, receipt: { tokenId: token, ...receipt }, previous }),
  };
}
export type TurnSource = ReturnType<typeof turnSource>;

const ownState = ({ env: { db }, key, run: { agentId } }: HeldRunCall) => (name: string) => getState(db, key, agentId, name);

/** The one session a titling run may read or title: the one its dispatch named. */
function ownSession({ env, key, run, now }: HeldRunCall) {
  const id = sessionNamedByRun(run), params = titlingParamsOf(run.runContext);
  return id === null || params === null ? null
    : { id, params, find: async () => getSession(env.db, key, id, now, await sessionQuietBefore(env, now)) };
}

/** The map run as it stands, with the source its checkout pinned. */
async function pinnedMap({ env: { db }, key, run: { id } }: HeldRunCall) {
  const run = await getRun(db, key, id);
  if (run === null) return 'absent';
  const source = mapSourcePinOfRun(run), repository = repositoryPinOfRun(run);
  return source === null || repository === null ? 'unpinned' : { run, source, commit: repository.commit };
}

const cardsOf = ({ run }: HeldRunCall) => assignmentOf<CardAssignment>(run.runContext, 'cards');
const sliceOf = ({ run }: HeldRunCall) => assignmentOf<LearningAssignment>(run.runContext, 'learning');

export const runTools = {
  report({ env: { db }, key, run, now }: HeldRunCall) {
    return { file: (offer: { action: string; summary: string; details: string | null; audit: unknown }) =>
      recordReport(db, key, { ...offer, runId: run.id, agentId: run.agentId, createdAt: now }) };
  },
  readState: (call: HeldRunCall) => ({ read: ownState(call) }),
  writeState(call: HeldRunCall) {
    const { env: { db }, key, run: { agentId }, now } = call;
    return {
      read: ownState(call),
      /**
       * Replaces the value only while it is still the one `held`. `mutateState` answers false when every attempt lost the
       * guard, which is contention rather than a landed write; the caller reads again either way.
       */
      async replace(name: string, held: string | null, value: string) {
        let matched = false;
        const settled = await mutateState(db, key, agentId, name, (live) => {
          matched = live === held;
          return matched ? value : null;
        }, now);
        return matched && settled;
      },
    };
  },
  listSpores({ env: { db }, key, run }: HeldRunCall) {
    return { window: readWindowFor(run.task), list: (options: Parameters<typeof listSporePage>[2]) => listSporePage(db, key, options) };
  },
  readSpore({ env: { db }, key, run: { id: runId, agentId, task }, now }: HeldRunCall) {
    return {
      window: readWindowFor(task),
      /** Counts one full read against this run's budget and answers the running total. */
      async spend() {
        let spent = 0;
        await mutateState(db, key, agentId, `${SPORE_READ_STATE_PREFIX}${runId}`, (current) => {
          const held = Number(current ?? 0);
          spent = (Number.isSafeInteger(held) && held > 0 ? held : 0) + 1;
          return String(spent);
        }, now);
        return spent;
      },
      async read(id: string) {
        const spore = await getSpore(db, key, id);
        if (spore === null) return null;
        const [supersededBy, supersedes] = await Promise.all([listSupersedingSporeIds(db, key, id), listSupersededSporeIds(db, key, id)]);
        return { spore, around: { superseded_by: supersededBy, supersedes } };
      },
    };
  },
  listSessions({ env: { db }, key, run, now }: HeldRunCall) {
    return { window: readWindowFor(run.task), list: (limit: number) => listSessionSummaries(db, key, { limit, state: 'ended', fidelity: 'full' }, now) };
  },
  titleMaterial(call: HeldRunCall) {
    const { env, key, run, tokenId, account } = call, { db } = env, session = ownSession(call);
    return { window: readWindowFor(run.task), session: session && {
      id: session.id, find: session.find,
      /** Serves the material and keeps it as what this attempt's title must be written from. */
      async serve() {
        const counts = await sessionCounts(db, key, session.id);
        await assertSessionMaterialReady(db, key.projectId, session.id);
        const material = await singleTurnMaterial(env, key.projectId, session.id);
        await rememberTitleMaterial(db, key.projectId, run.id, tokenId, material.snapshot);
        account.noteReads([session.id]);
        return { ...material, prompts: counts.prompts, turns: (await documentCounters(db, key, session.id))?.turns ?? 0 };
      },
    } };
  },
  writeTitle(call: HeldRunCall) {
    const { env: { db }, key: { projectId }, run, tokenId, now } = call, session = ownSession(call);
    return { session: session && {
      id: session.id, find: session.find,
      /** The material this attempt was served, or null where it has read none. Refuses while newer material waits to be published. */
      async served() {
        await assertSessionMaterialReady(db, projectId, session.id);
        return heldTitleMaterial(db, projectId, run.id, tokenId);
      },
      async store(title: string, summary: string, snapshot: NonNullable<Awaited<ReturnType<typeof heldTitleMaterial>>>) {
        const written = await storeSessionTitle(db, { projectId, sessionId: session.id, title, summary, snapshot,
          mode: session.params.mode === 'claim' ? 'first' : 'overwrite', by: session.params.by ?? null,
          attribution: { runId: run.id, toolName: TITLE_WRITE_TOOL, op: 'title', recordedAt: now, detail: { session_id: session.id } } });
        if (!written) await assertSessionMaterialReady(db, projectId, session.id);
        return written;
      },
    } };
  },
  readMap(call: HeldRunCall) {
    const { env: { db }, key } = call;
    return {
      async pinned() {
        const held = await pinnedMap(call);
        return typeof held === 'string' ? held : { commit: held.commit, unchanged: (current: Parameters<typeof mapInputUnchanged>[0]) => mapInputUnchanged(current, held.source) };
      },
      current: () => readCanopyMap(db, key),
      settings: () => readMapSettings(db),
    };
  },
  writeMap(call: HeldRunCall) {
    const { env: { db }, key, run, now } = call;
    return {
      async pinned() {
        const held = await pinnedMap(call);
        return typeof held === 'string' ? held : { commit: held.commit, write: (artifact: unknown) =>
          writeCanopyMap(db, key, held.run, artifact, now, { runId: run.id, toolName: MAP_WRITE_TOOL, op: 'write', recordedAt: now }) };
      },
      /** The map the Project holds now, and whether this run stored it. */
      async stored() {
        const current = await readCanopyMap(db, key);
        return current && { revision: current.revision, own: current.sourceRunId === run.id };
      },
    };
  },
  answerCuration({ env: { db }, key: { projectId }, run: { id: runId, agentId, runContext }, now }: HeldRunCall) {
    return { submit: (answer: Record<string, unknown>) => answerSporeCuration(answer, { db, projectId, runId, agentId, runContext, now }) };
  },
  resolvePlan({ env: { db }, key, run: { id: runId, runContext }, now }: HeldRunCall) {
    return { resolve: (offer: Parameters<typeof resolveAssignedPlan>[3]) => resolveAssignedPlan(db, key, { runId, runContext }, offer, now) };
  },
  cardMaterial(call: HeldRunCall) {
    const { env, key: { projectId: project }, run: { id: run }, tokenId: token } = call, held = cardsOf(call);
    return { assigned: held && {
      session: held.sessionId, turns: held.assignment.turns, pages: pagedMaterial(call),
      /** The session's live document, one for every turn of the call, or null while it has none. */
      async open() {
        const document = await SessionDocument.open(env, project, held.sessionId);
        return { generation: document?.generation ?? null, turn: (turn: string) => documentTurn(env, project, held.sessionId, turn, document) };
      },
      state: (turn: string) => turnSourceState(env.db, project, held.sessionId, turn),
      partial: (turn: string, hash: string, reason: string) => markTurnPartial(env.db, { project, session: held.sessionId, turn, hash, reason, run, token }),
    } };
  },
  readCardSource(call: HeldRunCall) {
    const held = cardsOf(call);
    return { assigned: held && {
      /** The source of an assigned turn, or null for any other. */
      source: (key: unknown) => {
        const turn = held.assignment.turns.find(assigned => assigned.turnKey === key);
        return turn ? turnSource(call, CARD_TOOL, held.sessionId, turn.turnKey) : null;
      },
    } };
  },
  writeCards(call: HeldRunCall) {
    const { env: { db }, key, run, now } = call, { projectId } = key, held = cardsOf(call);
    if (held === null) return { assigned: null };
    const { sessionId, assignment: { turns } } = held;
    return { assigned: {
      turns, material: materialOf(call),
      state: (turn: string) => turnSourceState(db, projectId, sessionId, turn),
      write: (cards: Parameters<typeof writeRunCards>[4], unavailable: readonly string[]) =>
        writeRunCards({ db }, projectId, sessionId, turns, cards, { runId: run.id, model: run.model }, now, turns.filter(turn => unavailable.includes(turn.turnKey))),
      remaining: () => runCardsRemaining(db, projectId, sessionId, run.id, turns),
      record: (written: number) => commitAttributedWrite(db, key, cardsWrittenStatement(db, projectId, sessionId, run.id, turns),
        { runId: run.id, toolName: CARD_TOOL, op: 'write', recordedAt: now, detail: { written } }),
    } };
  },
  learningMaterial(call: HeldRunCall) {
    const { env: { db }, key, run, now } = call, held = sliceOf(call);
    return { assigned: held && {
      session: held.sessionId, assignment: held.assignment, pages: pagedMaterial(call),
      cards: () => assignedCards(db, key.projectId, held.sessionId, held.assignment),
      /** Records the prompts behind the cards a page served, which a spore or a completion must later cite. */
      served: (prompts: readonly string[]) => recordServedPrompts(db, key, run.id,
        prompts.map(promptId => ({ promptId, sessionId: held.sessionId, createdAt: 0, endedAt: null })), now),
    } };
  },
  readLearningSource(call: HeldRunCall) {
    const { env: { db }, key } = call, held = sliceOf(call);
    return { assigned: held && {
      /** The card of this slice a turn holds, with that turn's source. */
      async card(turn: unknown) {
        const card = (await assignedCards(db, key.projectId, held.sessionId, held.assignment)).find(assigned => assigned.turnKey === turn);
        return card && { turn: card.turnKey, signal: card.signal, source: turnSource(call, LEARNING_TOOL, held.sessionId, card.turnKey) };
      },
    } };
  },
  completeLearning(call: HeldRunCall) {
    const { env: { db }, key, run, now } = call, held = sliceOf(call);
    return { assigned: held && {
      material: materialOf(call),
      complete: (handoff: string) => completeLearning(db, key.projectId, held.sessionId, run.id, held.assignment, handoff, now),
    } };
  },
};

export type RunPortName = keyof typeof runTools;
/** The one operation a run tool's handler is given. */
export type RunPort<N extends RunPortName> = Readonly<ReturnType<(typeof runTools)[N]>>;
