import { serveTurnSource } from './turn-source.js';
import { runRefusal, REPORT_NEXT } from '../../core/run-tool-contract.js';
import { assignmentOf } from '../../db/run-context.js';
/**
 * `myco_run_learning`: session learning's own material and completion.
 *
 * It takes no session argument. The session and the slice are the ones the claim wrote into the run's context, so a
 * run reads and completes exactly its assignment: it reads its slice's cards in answers the harness holds whole, may open
 * the raw turn behind a high-signal card from the turn's pages, and completes the slice. A completion or a spore write is
 * admitted only once this attempt has read every page of the last revision it started reading.
 */
import type { RunMaterial, RunPort } from '../../core/run-tools.js';
import type { ToolInput } from '../validate.js';
import {
  HANDOFF_MAX_BYTES,
  learningMaterialPages,
  type LearningAssignment,
  type LearningMaterial,
} from '../../core/learning-sessions.js';
import { LEARNING_TOOL } from '../../core/tool-catalogue.js';
import { materialUnread, servePage } from './material-page.js';

/** The refusal of a learning run's write ahead of the pages of its slice; null for a run with no slice, or one that has read it all. */
export function learningMaterialUnread(run: RunMaterial): ReturnType<typeof materialUnread> {
  return assignmentOf<LearningAssignment>(run.runContext, 'learning') === null ? null : materialUnread(run);
}

const unassigned = (read: boolean) => runRefusal({ what: 'learning', read, actual: 'this run carries no learning assignment', next: REPORT_NEXT });

export async function handleRunLearningMaterial(input: ToolInput, { assigned }: RunPort<'learningMaterial'>): Promise<unknown> {
  if (assigned === null) return unassigned(true);
  const { assignment, session } = assigned;
  const cards = await assigned.cards();
  const entries: LearningMaterial[] = cards.map((card) => ({ turn_key: card.turnKey, signal: card.signal, card: card.card, ...(card.partial ? { partial: true as const } : {}) }));
  const opening = {
    handoff: assignment.handoff,
    more_slices: assignment.more,
    ...(cards.length < assignment.turns.length ? { changed_since_assignment: assignment.turns.length - cards.length } : {}),
  };
  const page = await servePage(assigned.pages, input, entries, {
    paginate: () => learningMaterialPages(session, opening, entries),
    before: async (served) => {
      const onPage = new Set(served.map((entry) => entry.turn_key));
      await assigned.served(cards.filter((card) => onPage.has(card.turnKey)).flatMap((card) => card.promptIds));
    },
  });
  if ('refusal' in page) return page.refusal;
  return {
    session_id: session,
    ...(page.page === 1 ? opening : {}),
    revision: page.revision,
    page: page.page,
    ...page.next,
    cards: page.served,
  };
}

export async function handleRunLearningSource(input: ToolInput, { assigned }: RunPort<'readLearningSource'>): Promise<unknown> {
  if (assigned === null) return unassigned(true);
  const card = await assigned.card(input.turn_key);
  if (card === undefined)
    return runRefusal({
      what: 'raw turn read',
      read: true,
      actual: `turn_key ${JSON.stringify(input.turn_key)} names no card of this slice`,
      next: { tool: LEARNING_TOOL, op: 'material', page: 1 },
    });
  if (card.signal !== 'high')
    return runRefusal({
      what: 'raw turn read',
      read: true,
      actual: `turn ${card.turn} has signal ${card.signal}; expected high`,
      next: { tool: LEARNING_TOOL, op: 'material', page: 1 },
    });
  return serveTurnSource(card.source, input);
}

export async function handleRunLearningComplete(input: ToolInput, { assigned }: RunPort<'completeLearning'>): Promise<unknown> {
  if (assigned === null) return unassigned(false);
  const unread = materialUnread(assigned.material);
  if (unread !== null) return unread;
  const handoff = typeof input.handoff === 'string' ? input.handoff : '';
  if (new TextEncoder().encode(handoff).length > HANDOFF_MAX_BYTES)
    return runRefusal({
      what: 'learning completion',
      actual: `handoff is ${new TextEncoder().encode(handoff).length} UTF-8 bytes; the limit is ${HANDOFF_MAX_BYTES}`,
      next: { tool: LEARNING_TOOL, op: 'complete' },
      repair: 'Shorten handoff and supply it again.',
    });
  const result = await assigned.complete(handoff);
  return result.completed
    ? { completed: true, covered: result.covered }
    : runRefusal({ what: 'learning completion', actual: 'the session moved since this slice was assigned', next: REPORT_NEXT });
}
