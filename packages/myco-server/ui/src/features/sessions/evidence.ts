import type { SessionEvidence } from './wire';
import { count } from './words';

/** What each count is called where the session's agent does not report it. */
const UNREPORTED: Readonly<Record<'toolCalls' | 'failedTools' | 'mycoCalls', string>> = {
  toolCalls: 'tool calls', failedTools: 'failed tool calls', mycoCalls: 'Myco calls',
};

/** What an agent that reports none of something says, naming the agent: "Codex does not report file edits". */
export const unreportedWords = (agent: string, what: string): string => `${agent} does not report ${what}`;

/** A visible count is an observation; where the agent reports none, the words name the agent. */
export function countEvidence(answer: Pick<SessionEvidence, 'visibility' | 'counts'>, kind: 'toolCalls' | 'failedTools' | 'mycoCalls', singular: string, plural: string | undefined, agent: string): string {
  return answer.counts[kind] == null || answer.visibility[kind] === 'not_visible' ? unreportedWords(agent, UNREPORTED[kind]) : count(answer.counts[kind], singular, plural);
}

/** What an empty edited-files list says when the agent reports the edits its edit tool makes but not those made through a shell. */
export function editToolOnlyWords(agent: string): string {
  return `Myco sees ${agent}’s edits made with its edit tool and saw none; it can miss edits made through shell commands.`;
}

export function fileEditWords(edits: SessionEvidence['fileEdits'] | null | undefined, agent: string): string {
  if (edits != null && edits.state === 'count') return count(edits.count, 'file edited', 'files edited');
  if (edits != null && edits.state === 'unknown') return edits.observed > 0 ? `At least ${count(edits.observed, 'file edited', 'files edited')}` : `No edits seen from ${agent}’s edit tool`;
  return unreportedWords(agent, 'file edits');
}

/** Tool calls that ran and reported an error or a non-zero exit, as the header and About both say it. */
export function reportedErrorWords(answer: Pick<SessionEvidence, 'visibility'> & { reportedErrors?: number | null }, agent: string): string | null {
  if (answer.reportedErrors == null || answer.visibility.reportedErrors === 'not_visible') {
    // The agent reports them, but this session's turns were stored before Myco recorded them.
    return answer.visibility.failedTools === 'recorded' ? 'Tool errors were not recorded for this session' : unreportedWords(agent, 'tool errors');
  }
  return answer.reportedErrors === 0 ? null : `${count(answer.reportedErrors, 'tool call')} ended with an error`;
}
