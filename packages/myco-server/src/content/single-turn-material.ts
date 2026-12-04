import type { ContentStore } from '../core/adapters.js';
import { titleMaterialSnapshot, titleMaterialTurns } from '../db/documents/titling-material.js';
import { SessionDocument } from './session-pages.js';
import { openingRead } from './prompt-file-read.js';
import { speaker } from '../read/turn-lead.js';
import { replyWords } from '../ingest/parsers/registry.js';

import { answerBytes, headThatFits } from '../core/material-pages.js';
import { SINGLE_TURN_MATERIAL_CHARS, SINGLE_TURN_MATERIAL_JSON_BYTES, TITLE_HEAD_TURNS, TITLE_TAIL_TURNS, TITLE_TAIL_ANY_TURNS, TITLE_MIDDLE_TURNS } from '../core/titling-params.js';
const PROMPT_CHARS = 600;
const REPLY_CHARS = 600;
const FILE_CHARS = 1_000;
const MIDDLE_CHARS = 100;
const FULL_TURN_CHARS = 1_050;
/** The most one prompt or closing reply takes when a session has fewer full turns than the material has room for. */
const PROMPT_MAX_CHARS = 2_000;
const REPLY_MAX_CHARS = 4_000;
/** A stored reply is its turn's narration joined in order, so a clipped closing reply keeps more of its end. */
const REPLY_HEAD = 1 / 3;

const clip = (text: string, limit: number, head = 2 / 3) => {
  const line = text.replace(/\s+/g, ' ').trim();
  const start = Math.floor(limit * head);
  return line.length <= limit ? line : `${line.slice(0, start)} […] ${line.slice(start + 5 - limit)}`;
};
const fitLines = (lines: readonly string[], limit: number): string => {
  if (lines.join('\n').length <= limit) return lines.join('\n');
  const perLine = Math.floor((limit - lines.length + 1) / lines.length);
  return lines.map(line => clip(line, perLine)).join('\n');
};

/**
 * Opening instruction turns and closing turns with closing replies; file context comes only from that turn's stored read.
 * A session with fewer full turns than the material holds gives each the room the others would have taken.
 */
export async function singleTurnMaterial(env: ContentStore, project: string, session: string) {
  const held = await titleMaterialSnapshot(env.db, project, session);
  const doc = await SessionDocument.open(env, project, session);
  if (held === null || doc === null || doc.generation !== held.generation || held.instructionPrompts === 0 || held.throughTurnKey == null || held.throughTurnRevision == null) throw new Error('title_material_unavailable');
  const turns = await titleMaterialTurns(env.db, project, session, held);
  const lines = [`Agent: ${held.agent ?? 'unknown'}. Recorded person turns: ${held.personTurns}. The session has ${held.turnCount} turns.`,
    `Material spans the session: first ${TITLE_HEAD_TURNS} instruction turns and last ${TITLE_TAIL_TURNS} turns (the last ${TITLE_TAIL_ANY_TURNS} whoever opened them) with closing replies; up to ${TITLE_MIDDLE_TURNS} evenly spaced middle turn previews. Text is bounded at ${SINGLE_TURN_MATERIAL_CHARS} characters and ${SINGLE_TURN_MATERIAL_JSON_BYTES} JSON bytes.`];
  const room = Math.max(1, (TITLE_HEAD_TURNS + TITLE_TAIL_TURNS) / Math.max(1, turns.filter(turn => turn.full).length));
  for (const turn of turns) {
    if (!turn.full) { lines.push(`[Middle turn; ${speaker(turn.origin)}] ${clip(turn.preview ?? '', MIDDLE_CHARS)}`); continue; }
    const section: string[] = [];
    const opening = await doc.ownerPages(turn.promptId, 0, 1);
    const records = opening.pages.flatMap(p => p.records);
    const prompt = records.find(r => r.k === 'prompt' && r.id === turn.promptId);
    if (prompt === undefined) throw new Error('title_prompt_unavailable');
    const text = await doc.body(prompt, 'text');
    if (text === null) throw new Error('title_prompt_unavailable');
    section.push(`[${speaker(turn.origin)}] ${clip(text, Math.min(PROMPT_MAX_CHARS, Math.floor(PROMPT_CHARS * room)))}`);
    const output = openingRead(records, text);
    if (output !== null) section.push(`[Opening text read for this prompt] ${clip(output, FILE_CHARS)}`);
    const last = await doc.lastPage(turn.promptId);
    const closing = last === null || last === 0 ? opening : await doc.ownerPages(turn.promptId, last, 1);
    const reply = closing.pages.flatMap(p => p.records).reverse().find(r => r.k === 'reply' && r.prompt_id === turn.promptId);
    const replyText = reply === undefined ? null : await doc.body(reply, 'text');
    if (replyText !== null) section.push(`[Agent closing reply] ${clip(replyWords(held.agent, replyText), Math.min(REPLY_MAX_CHARS, Math.floor(REPLY_CHARS * room)), REPLY_HEAD)}`);
    lines.push(...fitLines(section, Math.floor(FULL_TURN_CHARS * room)).split('\n'));
  }
  const text = fitLines(lines, SINGLE_TURN_MATERIAL_CHARS);
  const boundedLines = text.split('\n');
  const fitted = headThatFits(text, SINGLE_TURN_MATERIAL_JSON_BYTES, head => answerBytes(fitLines(boundedLines, head.length)));
  return { text: fitLines(boundedLines, fitted.length), snapshot: held };
}
