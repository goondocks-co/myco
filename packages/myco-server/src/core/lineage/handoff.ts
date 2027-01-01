/** Myco's own handoff as evidence of lineage: the block a plan carries names the session that wrote it. */
import { MAX_ID_CHARS } from '@goondocks/myco-shared/member-protocol';

/** The tool that says so, by the id it is declared with. */
export const HANDOFF_SOURCE = 'myco';

const START = '<!-- myco-handoff:start -->', END = '<!-- myco-handoff:end -->';
const SOURCE_SESSION = /^[ \t]*[-*][ \t]+\**Source session:?\**:?[ \t]*`?([^\s`*:][^\s`]*)/im;

/** What a plan's handoff block says: the session it names, null where none can be read; null for a plan without one. */
export function handoffOf(content: string): { session: string | null } | null {
  const start = content.indexOf(START), end = start === -1 ? -1 : content.indexOf(END, start);
  if (end === -1) return null;
  const named = SOURCE_SESSION.exec(content.slice(start + START.length, end))?.[1]?.replace(/[,;]$/, '');
  return { session: named === undefined || named.length > MAX_ID_CHARS ? null : named };
}
