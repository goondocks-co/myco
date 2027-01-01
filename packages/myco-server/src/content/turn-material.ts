import { isInstructionOrigin } from '../read/extraction-origins.js';
import { editedFiles } from './tool-rollup.js';
import { sourceBytes } from './turn-source.js';
/**
 * A turn as the card rules read it, built from the records of its own pages. The publisher builds it from the pages it
 * writes; card settlement and the card and learning runs build it from the live document.
 */
import type { ContentStore } from '../core/adapters.js';
import type { TurnInput } from '../core/turn-card-rules.js';
import type { DocRecord } from './document.js';
import { SessionDocument, TURN_PAGES } from './session-pages.js';

/** The canonical plan a plan appearance belongs to. */
const planKeyOf = (record: DocRecord): string => (typeof record.plan_key === 'string' ? record.plan_key : record.id);

/** A prompt as an instruction reads: an answer brought by a tool stands with what it answers, since "Yes" alone decides nothing. */
const asked = ({ text, through }: DocRecord): string => {
  const said = typeof text === 'string' ? text : '';
  return through?.question === undefined ? said : `${said}\n\n(This answers a question of the agent:)\n${through.question}`;
};

const saidBy = ({ origin, through }: DocRecord): { origin: string; from?: string } =>
  ({ origin: typeof origin === 'string' && origin !== '' ? origin : 'user', ...(through?.from == null ? {} : { from: through.from }) });

/** The turn a document's records describe; a plan appears as its latest appearance. */
export function turnInput(turnKey: string, records: readonly DocRecord[]): TurnInput | null {
  const prompt = records.find((record) => record.k === 'prompt' && record.id === turnKey);
  if (prompt === undefined) return null;
  const s = (value: unknown): string => (typeof value === 'string' ? value : '');
  return {
    turnKey, ...saidBy(prompt), prompt: asked(prompt),
    steering: records.filter((r) => r.k === 'prompt' && r.id !== turnKey && r.claim !== 'context' && isInstructionOrigin(r.origin)).map((r) => ({ promptId: r.id, text: asked(r), ...saidBy(r) })),
    replies: records.filter((r) => r.k === 'reply').map((r) => ({ responseId: r.id, text: s(r.text) })),
    tools: records.filter((r) => r.k === 'tool').map((r) => ({
      toolCallId: r.id, nested: r.nested === true, toolName: s(r.tool_name), input: typeof r.input === 'string' ? r.input : null,
      output: typeof r.output_preview === 'string' ? r.output_preview : null, success: r.success === 1,
      fileChanging: editedFiles(r, typeof r.harness === 'string' ? r.harness : null).length > 0,
      errorMessage: typeof r.error_message === 'string' ? r.error_message : null,
    })),
    plans: [...new Map(records.filter((r) => r.k === 'plan').map((r) => [planKeyOf(r), r])).values()].map((r) => ({
      planKey: planKeyOf(r), title: typeof r.title === 'string' ? r.title : null, status: s(r.status), content: typeof r.content === 'string' ? r.content : null,
    })),
  };
}

/** A turn preview, and whether every source page and body was held inline in that read. */
interface DocumentTurn { input: TurnInput; complete: boolean; bytes: number }

/**
 * A turn of the session's live document, read from at most `TURN_PAGES` of its pages: the first `TURN_PAGES - 1`, and
 * its last page when more remain. Null when the session has no live document or the document holds no such turn. A turn
 * whose pages between the head and the last page go unread, or whose records hold separate bodies, is not complete. A caller reading several turns of one
 * session passes its document.
 */
export async function documentTurn(env: ContentStore, projectId: string, sessionId: string, turnKey: string,
  document?: SessionDocument | null): Promise<DocumentTurn | null> {
  const doc = document === undefined ? await SessionDocument.open(env, projectId, sessionId) : document;
  if (doc === null) return null;
  const head = await doc.ownerPages(turnKey, 0, TURN_PAGES - 1);
  const last = head.more ? await doc.lastPage(turnKey) : null;
  const tail = last === null ? [] : (await doc.ownerPages(turnKey, last, 1)).pages;
  const input = turnInput(turnKey, [...head.pages, ...tail].flatMap((page) => page.records));
  if (input !== null && await doc.openedByAnother() === turnKey) input.origin = 'agent_dispatch';
  const pages = [...head.pages, ...tail];
  return input === null ? null : { input, bytes: pages.flatMap(page => page.records).reduce((sum, record) => sum + sourceBytes(record), 0), complete: (!head.more || last === head.pages.length)
    && pages.every(page => !page.skippedRecords && page.records.every(record => Object.keys(record.bodies ?? {}).length === 0)) };
}

/** The turn's input as `documentTurn` reads it, complete or not. */
export async function documentTurnInput(env: ContentStore, projectId: string, sessionId: string, turnKey: string,
  document?: SessionDocument | null): Promise<TurnInput | null> {
  return (await documentTurn(env, projectId, sessionId, turnKey, document))?.input ?? null;
}
