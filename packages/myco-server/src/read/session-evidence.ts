import { CAPTURE_RULE_BUNDLES } from '@goondocks/myco-shared/capture-rules-data';
import type { TranscriptEvidence } from '@goondocks/myco-shared/transcript-evidence';
import type { ContentStore } from '../core/adapters.js';
import { documentUnplacedFailures } from '../content/session-turns.js';
import { documentCounters } from './document-catalog.js';
import type { ProjectKey } from './scope.js';

const UNSEEN_TRANSCRIPT_EVIDENCE: TranscriptEvidence = {
  toolCalls: 'not_visible', failedTools: 'not_visible', mycoCalls: 'not_visible', filesEdited: 'not_visible', commits: 'member_report_required',
};

/**
 * Transcript facts have declared coverage; file paths are observations and never a complete count of shell edits.
 * Tool calls only an agent's hooks report are counted where the session holds any; a session that holds none was
 * imported or ran without them, so its calls are unseen, never zero.
 */
export function sessionEvidence(agent: string | null, held: Awaited<ReturnType<typeof documentCounters>>, unplacedFailed = 0) {
  const counts = held === null ? null : { ...held, failedTools: held.failedTools + unplacedFailed };
  const declared = CAPTURE_RULE_BUNDLES.find(bundle => bundle.name === agent)?.transcriptEvidence ?? UNSEEN_TRANSCRIPT_EVIDENCE;
  const reported = (counts?.toolCalls ?? 0) > 0 ? 'recorded' as const : 'not_visible' as const;
  const seen = (kind: 'toolCalls' | 'failedTools' | 'mycoCalls') => declared[kind] === 'observed' ? reported : declared[kind];
  const visibility = { ...declared, toolCalls: seen('toolCalls'), failedTools: seen('failedTools'), mycoCalls: seen('mycoCalls') };
  const visible = (kind: 'toolCalls' | 'failedTools' | 'mycoCalls') => visibility[kind] === 'not_visible' ? 0 : counts?.[kind] ?? 0;
  const toolCalls = visible('toolCalls');
  const toolsByName = visibility.toolCalls === 'recorded' ? counts?.toolsByName ?? [] : [];
  const otherCalls = toolCalls - toolsByName.reduce((total, tool) => total + tool.count, 0);
  const toolEvidenceReady = counts?.toolEvidenceReady === true;
  const nestedVisibility = toolEvidenceReady && visibility.failedTools === 'recorded' ? 'recorded' as const : 'not_visible' as const;
  const observedFilesEdited = counts?.filesEdited ?? 0;
  const fileEdits = visibility.filesEdited === 'recorded' ? { state: 'count' as const, count: observedFilesEdited }
    : visibility.filesEdited === 'observed' ? { state: 'unknown' as const, observed: observedFilesEdited } : { state: 'not_visible' as const };
  return { visibility: { ...visibility, commits: 'not_visible' as const, nestedToolCalls: nestedVisibility }, toolEvidenceReady, toolCalls, failedTools: visible('failedTools'), mycoCalls: visible('mycoCalls'),
    scriptCalls: counts?.scriptCalls ?? 0, unplacedToolCalls: visibility.toolCalls === 'recorded' ? counts?.unplacedToolCalls ?? 0 : 0,
    toolsByName: otherCalls > 0 && toolsByName.length > 0 ? [...toolsByName, { toolName: 'other', count: otherCalls }] : toolsByName,
    fileEdits, filesEdited: observedFilesEdited, observedFilesEdited,
    turns: counts?.turns ?? 0, personTurns: counts?.userTurns ?? 0, promptEntries: counts?.prompts ?? 0,
    nestedToolCalls: counts?.nestedToolCalls ?? 0,
    unplacedFailedTools: visibility.failedTools === 'recorded' ? unplacedFailed : 0,
    counts: { userPrompts: counts?.userPrompts ?? 0, mycoCalls: visible('mycoCalls'), prompts: counts?.prompts ?? 0,
      promptEntries: counts?.prompts ?? 0, toolCalls, failedTools: visible('failedTools'),
      responses: counts?.replies ?? 0, plans: counts?.plans ?? 0, attachments: counts?.attachments ?? 0 } };
}

/** One session's evidence, the page's and the agent's tools' one read: its call and failure counts cover the same calls, those no turn holds included. */
export async function readSessionEvidence(content: ContentStore, scope: ProjectKey, session: { sessionId: string; agent: string | null }) {
  const counts = await documentCounters(content.db, scope, session.sessionId);
  const unplacedFailed = (counts?.unplacedToolCalls ?? 0) > 0 ? await documentUnplacedFailures(content, scope, session.sessionId) : 0;
  return sessionEvidence(session.agent, counts, unplacedFailed);
}
