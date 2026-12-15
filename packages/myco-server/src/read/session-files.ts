import type { RelationalStore } from '../core/adapters.js';
import { sessionPathPage, type PathKind } from '../db/documents/session-paths.js';
import { CARD_FILES_TURNS, sessionCardFields } from '../db/learning/card-files.js';
import { readCard } from '@goondocks/myco-shared/turn-card';
import { clampLimit, decodeCursor, encodeCursor, type ProjectKey } from './scope.js';

export async function sessionFiles(db: RelationalStore, scope: ProjectKey, sessionId: string,
  opts: { kind: PathKind; cursor?: string; limit?: number }) {
  const after = opts.cursor === undefined ? null : decodeCursor(opts.cursor);
  const limit = clampLimit(opts.limit);
  const { rows, capped } = await sessionPathPage(db, { project: scope.projectId, session: sessionId, kind: opts.kind, after: after?.id ?? null, limit: limit + 1 });
  const files = rows.slice(0, limit).map(row => ({ path: row.path, calls: row.tool_calls, edits: row.edits, lastTurn: row.last_turn }));
  const named = files.length === 0 && after === null && opts.kind === 'edited' ? await summaryFiles(db, scope.projectId, sessionId) : NONE_NAMED;
  return { files, nextCursor: rows.length > limit ? encodeCursor(0, files.at(-1)!.path) : null,
    capped, shellEditsUnseen: true as const, ...named };
}

/** The most file names the summaries' list carries. */
const SUMMARY_FILES = 200;

const NONE_NAMED = { namedInSummaries: [] as string[], summaryTurnsRead: null as number | null, namedCut: false };

/**
 * The files the session's turn summaries name, sorted, for a session whose tools edited none Myco could see.
 * `summaryTurnsRead` is set when the session has more turns than were read; `namedCut` when more files were named than are listed.
 */
async function summaryFiles(db: RelationalStore, projectId: string, sessionId: string): Promise<typeof NONE_NAMED> {
  const named = new Set<string>();
  const cards = await sessionCardFields(db, projectId, sessionId);
  for (const fields of cards.fields) for (const file of readCard(fields)?.files ?? []) named.add(file);
  return { namedInSummaries: [...named].sort().slice(0, SUMMARY_FILES), summaryTurnsRead: cards.more ? CARD_FILES_TURNS : null, namedCut: named.size > SUMMARY_FILES };
}
