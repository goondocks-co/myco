import { runRefusal, REPORT_NEXT } from '../../core/run-tool-contract.js';
/**
 * `myco_run_sessions`: settled sessions as material, and this run's own session.
 *
 * `list` reads full-fidelity sessions only. Everything that assembles material
 * for a model reads the full-fidelity set; a person browsing history reads the
 * other. A session whose transcript is known to be incomplete is material a run
 * would reason over as if it were whole.
 *
 * `material` and `title` take no session argument. The session is the one the
 * dispatch named, resolved from the run row before any handler runs, so there
 * is no id for a caller to get wrong and no check to forget. The titling mode
 * is the dispatch's too: at a session's end a title is written only where none
 * exists, on an owner's ask or a refresh over whatever is there. The material is
 * read from the session's document once its publisher has caught up, and is
 * recorded as the run's read of its session.
 */
import type { RunPort } from '../../core/run-tools.js';
import { cleanSummary, cleanTitle, normalizeTitle } from '../../core/titling.js';
import { SUMMARY_MAX_CHARS, TITLE_MAX_CHARS } from '../../core/titling-params.js';
import { preview } from '../../core/run-material.js';
import { TITLE_WRITE_TOOL } from '../../core/tool-catalogue.js';
import type { ToolInput } from '../validate.js';

const int = (v: unknown): number | undefined => (typeof v === 'number' && Number.isSafeInteger(v) ? v : undefined);

export async function handleRunSessionList(input: ToolInput, { window, list }: RunPort<'listSessions'>): Promise<unknown> {
  const page = await list(Math.min(Math.max(int(input.limit) ?? window.sessionPage, 1), window.sessionPage));
  return {
    sessions: page.rows.map((row) => ({
      id: row.sessionId, prompt_count: row.promptCount, turnCount: row.turnCount,
      label: preview(row.label, window.sessionLabelChars),
      started_at: row.startedAt,
      ended_at: row.endedAt,
      title: preview(row.title, window.sessionTitleChars),
      summary: preview(row.summary, window.sessionSummaryChars),
    })),
  };
}

const sessionRefusal = (id: string | null, read: boolean) =>
  runRefusal({ what: 'session title', read, actual: id === null ? 'this run names no session' : `assigned session ${id} not found`, next: REPORT_NEXT });

export async function handleRunSessionMaterial(_input: ToolInput, { window, session: own }: RunPort<'titleMaterial'>): Promise<unknown> {
  if (own === null) return sessionRefusal(null, true);
  const session = await own.find();
  if (session === null) return sessionRefusal(own.id, true);
  const material = await own.serve();
  return {
    session_id: own.id,
    status: session.endedAt === null ? 'active' : 'completed',
    agent: session.agent,
    branch: session.branch,
    prompt_count: material.prompts,
    turnCount: material.turns,
    ...(session.title === null ? {} : { current_title: preview(session.title, window.sessionTitleChars) }),
    ...(session.summary === null ? {} : { current_summary: preview(session.summary, window.sessionSummaryChars) }),
    through_turn_revision: material.snapshot.throughTurnRevision,
    through_turn_key: material.snapshot.throughTurnKey,
    through_turn_count: material.snapshot.turnCount,
    material: material.text,
  };
}

export async function handleRunSessionTitle(input: ToolInput, { session: own }: RunPort<'writeTitle'>): Promise<unknown> {
  if (own === null) return sessionRefusal(null, false);
  if ((await own.find()) === null) return sessionRefusal(own.id, false);
  const title = typeof input.title === 'string' ? cleanTitle(input.title) : null;
  const summary = typeof input.summary === 'string' ? cleanSummary(input.summary) : null;
  if (title === null || summary === null) {
    return runRefusal({
      what: 'session title and summary',
      actual: `title is ${typeof input.title === 'string' ? normalizeTitle(input.title).length : 'missing or not text'} characters (1–${TITLE_MAX_CHARS}); summary is ${typeof input.summary === 'string' ? input.summary.trim().length : 'missing or not text'} characters (1–${SUMMARY_MAX_CHARS})`,
      next: { tool: TITLE_WRITE_TOOL, op: 'title' },
      repair: 'Supply both title and summary within these limits.',
    });
  }
  const snapshot = await own.served();
  if (snapshot === null) return runRefusal({ what: 'session title and summary', actual: 'the run has not read session material', next: { tool: TITLE_WRITE_TOOL, op: 'material' } });
  return { session_id: own.id, written: await own.store(title, summary, snapshot) };
}
