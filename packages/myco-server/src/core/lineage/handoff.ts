/** Myco's own handoff as evidence of lineage: the block a plan carries names the session that wrote it. */

/** The tool that says so, by the id it is declared with. */
export const HANDOFF_SOURCE = 'myco';

const BLOCK = /<!-- myco-handoff:start -->([^]*?)<!-- myco-handoff:end -->/;
const SOURCE_SESSION = /^[ \t]*-[ \t]*\*\*Source session:\*\*[ \t]*`?([A-Za-z0-9._:-]{1,384})`?[ \t]*$/m;

/** The session that handed the plan's work over, as its handoff block names it; null for a plan that hands nothing over. */
export const handoffSource = (content: string): string | null => SOURCE_SESSION.exec(BLOCK.exec(content)?.[1] ?? '')?.[1] ?? null;
