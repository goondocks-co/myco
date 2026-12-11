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

/** The failure count's label names the outcome evidence the stored turns carry. */
export function failedToolWords(answer: SessionEvidence, agent: string) {
  if (answer.visibility.failedTools !== 'recorded') return { label: unreportedWords(agent, UNREPORTED.failedTools) };
  const value = answer.counts.failedTools;
  const subject = value === 1 ? 'tool call' : 'tool calls';
  return { value, label: `${subject} ${answer.toolEvidenceReady ? 'failed' : 'did not succeed'}` };
}
