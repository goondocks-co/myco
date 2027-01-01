/** Myco's own handoff as evidence of lineage: the block a plan carries names the session that wrote it. */

/** The tool that says so, by the id it is declared with. */
export const HANDOFF_SOURCE = 'myco';

const START = '<!-- myco-handoff:start -->', END = '<!-- myco-handoff:end -->';
const SOURCE_SESSION = /^[ \t]*[-*][ \t]+\**Source session:?\**:?[ \t]*`?([A-Za-z0-9][A-Za-z0-9._:-]{0,383})/im;

/** What a plan's handoff block says: the session it names, null where none can be read; null for a plan without one. */
export function handoffOf(content: string): { session: string | null } | null {
  const start = content.indexOf(START), end = start === -1 ? -1 : content.indexOf(END, start);
  return end === -1 ? null : { session: SOURCE_SESSION.exec(content.slice(start + START.length, end))?.[1] ?? null };
}
