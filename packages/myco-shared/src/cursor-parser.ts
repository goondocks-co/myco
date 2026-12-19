/**
 * A block the agent adds around or instead of what a person typed. Cursor
 * names every one in snake_case (`<git_status>`, `<image_files>`,
 * `<available_subagent_types>`), besides `<timestamp>`; a tag a person types,
 * such as `<b>`, is neither.
 */
const AGENT_BLOCK = String.raw`<((?:[a-z]+_)+[a-z]+|timestamp)>[\s\S]*?</\1>`;
const ONLY_AGENT_BLOCKS = new RegExp(`^(?:\\s*${AGENT_BLOCK})+\\s*$`);

/**
 * What the person typed: every `<user_query>` block the line carries, in
 * order; else, for a line with none, its text as typed — or nothing, when the
 * line is only blocks the agent injected.
 */
export function cursorPromptText(text: string): string {
  const queries = [...text.matchAll(/<user_query>\s*([\s\S]*?)\s*<\/user_query>/g)].map((m) => (m[1] ?? '').trim()).filter((q) => q !== '');
  if (queries.length > 0) return queries.join('\n\n');
  return ONLY_AGENT_BLOCKS.test(text) ? '' : text.trim();
}

/** The prompt a Cursor transcript line holds: its text blocks as the person typed them, or nothing for any other line. */
export function cursorLinePrompt(line: Record<string, unknown>): string {
  const content = line.role !== 'user' ? undefined : (line.message as { content?: unknown } | null | undefined)?.content;
  if (typeof content === 'string') return cursorPromptText(content);
  if (!Array.isArray(content)) return '';
  return cursorPromptText(content.flatMap((block: { type?: unknown; text?: unknown } | null) =>
    block !== null && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n\n'));
}

/** A delegated conversation is named by its parent directory and its own file name in either layout. */
export function delegatedTranscript(file: string | undefined) {
  const match = /[/\\]([^/\\]+)([/\\]subagents[/\\])([^/\\]+)(?:[/\\]\3)?\.jsonl$/.exec(file ?? '');
  if (!match || !file) return;
  const [, parentId, directory, childId] = match;
  const flat = file.slice(0, match.index + 1) + parentId + directory + childId + '.jsonl';
  return { parentId: parentId!, childId: childId!, flat };
}
