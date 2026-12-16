import { runRefusal, REPORT_NEXT } from '../../core/run-tool-contract.js';
/**
 * `myco_run_cards`: the card stage's own material and writes.
 *
 * It takes no session argument. The session and the turns are the ones the claim wrote into the run's context, so a
 * run reads and writes exactly its assignment: the trimmed input of each turn, read from the turn's pages and served in
 * answers the harness holds whole, and one card per turn. A write requires every preview page of this attempt's material
 * revision. Each complete card also requires its turns' omitted source; a recorded partial turn uses its excerpt.
 */
import type { RunPort } from '../../core/run-tools.js';
import type { ToolInput } from '../validate.js';
import { cardMaterialPages, parseCardWrites, type CardMaterial } from '../../core/turn-cards.js';
import { trimTurn } from '../../core/turn-card-rules.js';
import { TURN_SOURCE_MAX_BYTES, type RequiredTurnSource } from '../../core/turn-source.js';
import { serveTurnSource, turnSourceUnread } from './turn-source.js';
import { CARD_TOOL } from '../../core/tool-catalogue.js';
import { materialUnread, servePage } from './material-page.js';
import { materialRead, MATERIAL_CHANGED } from '../../core/material-pages.js';

const unassigned = () => runRefusal({ what: 'cards', actual: 'this run carries no card assignment', next: REPORT_NEXT });

export async function handleRunCardMaterial(input: ToolInput, { assigned }: RunPort<'cardMaterial'>): Promise<unknown> {
  if (assigned === null) return unassigned();
  const turns: CardMaterial[] = [];
  const unavailable: string[] = [];
  const document = await assigned.open();
  for (const turn of assigned.turns) {
    const material = await document.turn(turn.turnKey);
    if (material !== null) {
      const trimmed = trimTurn(material.input);
      const location = await assigned.state(turn.turnKey);
      if (location === null || location.generation !== document.generation)
        return { ...runRefusal({ what: 'card material', read: true, actual: 'the live source changed while material was read',
          next: { tool: CARD_TOOL, op: 'material', page: 1 } }), code: MATERIAL_CHANGED };
      const bytes = location.bytes ?? material.bytes;
      const complete = material.complete && trimmed.complete;
      const partial = location.partial ?? (!complete && bytes > TURN_SOURCE_MAX_BYTES ? 'source_cap' : null);
      if (partial !== null && location.partial === null) await assigned.partial(turn.turnKey, location.hash, partial);
      turns.push({ turn_key: turn.turnKey, input: trimmed.text, complete,
        ...(partial === null ? {} : { partial_reason: partial }), source_revision: location.hash });
    }
    else if (document.generation !== null) unavailable.push(turn.turnKey);
  }
  const page = await servePage(assigned.pages, input, turns, { paginate: () => cardMaterialPages(assigned.session, turns), unavailable,
    sources: turns.filter(turn => !turn.complete && turn.partial_reason === undefined).map(turn => ({ turnKey: turn.turn_key, revision: turn.source_revision! })) });
  if ('refusal' in page) return page.refusal;
  return { session_id: assigned.session, revision: page.revision, page: page.page, ...page.next, turns: page.served };
}

export async function handleRunCardSource(input: ToolInput, { assigned }: RunPort<'readCardSource'>): Promise<unknown> {
  if (assigned === null) return unassigned();
  const source = assigned.source(input.turn_key);
  if (source === null) return runRefusal({ what: 'raw turn', read: true, actual: `turn_key ${JSON.stringify(input.turn_key)} is not assigned`,
    next: { tool: CARD_TOOL, op: 'material', page: 1 } });
  return serveTurnSource(source, input);
}

export async function handleRunCardWrite(input: ToolInput, { assigned }: RunPort<'writeCards'>): Promise<unknown> {
  if (assigned === null) return unassigned();
  const unread = materialUnread(assigned.material);
  if (unread !== null) return unread;
  const read = materialRead(assigned.material.runContext, assigned.material.tokenId)!;
  if (input.revision !== read.revision)
    return {
      ...runRefusal({
        what: 'cards',
        actual: `revision is ${JSON.stringify(input.revision) ?? 'missing'}; expected ${JSON.stringify(read.revision)}`,
        next: { tool: CARD_TOOL, op: 'material', page: 1 },
      }),
      code: MATERIAL_CHANGED,
    };
  const writes = parseCardWrites(input.cards, new Set(assigned.turns.map((turn) => turn.turnKey)));
  if (typeof writes === 'string')
    return runRefusal({
      what: 'cards',
      actual: writes,
      repair: 'Correct the named card and retain the material revision.',
      next: { tool: CARD_TOOL, op: 'write', revision: read.revision },
    });
  const sources: RequiredTurnSource[] = [];
  for (const source of read.sources ?? []) {
    if (writes.length > 0 && !writes.some(write => write.turns.includes(source.turnKey))) continue;
    const current = await assigned.state(source.turnKey);
    if (current !== null && current.hash === source.revision && current.partial === null) sources.push(source);
  }
  const refused: { turns: string[]; ok: false; error: string; code: string }[] = [];
  const admitted = writes.filter(write => {
    const unread = turnSourceUnread(assigned.material, CARD_TOOL, sources.filter(source => write.turns.includes(source.turnKey)));
    if (unread === null) return true;
    refused.push({ turns: write.turns, ...unread });
    return false;
  });
  const result = await assigned.write(admitted, read.unavailable ?? []);
  if (writes.length === 0 && read.items > 0) {
    const unavailable = new Set(read.unavailable ?? []);
    const missing = (await assigned.remaining()).filter((key) => !unavailable.has(key));
    if (missing.length > 0) {
      const unread = turnSourceUnread(assigned.material, CARD_TOOL, sources.filter(source => missing.includes(source.turnKey)));
      if (unread !== null) return unread;
      return runRefusal({
        what: 'cards',
        actual: `missing turns: ${missing.join(', ')}; each needs exactly one card`,
        next: { tool: CARD_TOOL, op: 'write', revision: read.revision },
        repair: 'Supply cards naming these turns.',
      });
    }
  }
  await assigned.record(result.written);
  return { ...(refused.length > 0 && admitted.length === 0 ? refused[0] : {}), written: result.written, changed_since_served: result.changed, ...(refused.length === 0 ? {} : { refused }) };
}
