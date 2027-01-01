/**
 * The messages a tool brought into a session, from the tags its plugin marks them with. They come in text a hook or the
 * harness adds, among the tool's own words to the agent; only what stands inside the tags is anybody's message.
 */
import type { MessageMarks, PluginManifest } from './contract.js';

/** The kind of a prompt record that holds what a hook added beside another prompt. */
export const INJECTED_KIND = 'injected';

export interface PluginMessage {
  /** The plugin whose tool brought it, by id. */
  plugin: string;
  /** Who wrote it; null for the session's own person. */
  from: string | null;
  text: string;
  /** What it answers, which the tool tells apart from the sender's words. */
  question: string | null;
}

/** A tag alone on its line. */
const OPENING = /^<([a-z][a-z0-9:_-]*)((?: [a-z][a-z0-9_-]*="[^"<>]*")*)>$/;
const ATTRIBUTE = / ([a-z][a-z0-9_-]*)="([^"]*)"/g;
const ENTITIES: Readonly<Record<string, string>> = { '&quot;': '"', '&#39;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' };
const NAME_CHARS = 80;
/**
 * What a background command or another agent reports stands inside these, and a tag in there is quoted, not delivered.
 * A report may itself hold the closing tag, so all up to the last one counts as reported, and all of an unclosed one.
 */
export const REPORT_TAGS: readonly string[] = ['task-notification', 'subagent_notification'];
const REPORT = new RegExp(`^[ \\t]*<(${REPORT_TAGS.join('|')})(?=[\\s>])`, 'gm');

/** The tags a tool's marks name. */
export const tagsOf = (marks: MessageMarks | undefined): string[] => marks === undefined ? [] : [marks.tag, ...(marks.question === undefined ? [] : [marks.question.tag])];

/** Whether a text may hold a message of some tool, whichever plugins there are: a tag alone on its line before a quoted one. */
export const mayHoldMessage = (text: string): boolean => /^<[a-z][a-z0-9:_-]*(?: [a-z][a-z0-9_-]*="[^"<>]*")*>\r?\n>/m.test(text);

/** The beginning of a text, never half a character at its end. */
export const clipped = (text: string, chars: number): string => text.slice(0, chars).replace(/[\uD800-\uDBFF]$/, '');
const unescaped = (value: string): string => value.replace(/&(?:quot|#39|lt|gt|amp);/g, (entity) => ENTITIES[entity]!);

/** A text without what is reported in it. An opening tag may run over several lines; one that never closes opens nothing. */
function withoutReports(text: string): string {
  let kept = '', from = 0;
  for (const { index, 0: opening, 1: tag } of text.matchAll(REPORT)) {
    if (index < from) continue;
    const opened = text.indexOf('>', index + opening.length);
    if (opened < 0) break;
    kept += text.slice(from, index);
    const closing = `</${tag}>`, closed = text.lastIndexOf(closing);
    if (closed <= opened) return kept;
    from = closed + closing.length;
  }
  return kept + text.slice(from);
}

/** The messages of these plugins' tools, in order. A tag counts alone on its line, and with every line up to its end quoted with `>`. */
export function messagesIn(text: string, plugins: readonly PluginManifest[]): PluginMessage[] {
  const known = new Map(plugins.flatMap(({ id, messages: marks }) => tagsOf(marks).map((tag) => [tag, { plugin: id, marks: marks! }] as const)));
  if (known.size === 0 || !mayHoldMessage(text)) return [];
  const lines = withoutReports(text).split(/\r?\n/);
  const questions = new Map<string, string>(), found: PluginMessage[] = [];
  for (let at = 0; at < lines.length; at++) {
    const [, tag = '', given = ''] = OPENING.exec(lines[at]!) ?? [], of = known.get(tag);
    if (of === undefined) continue;
    let end = at + 1;
    while (lines[end]?.startsWith('>')) end++;
    if (lines[end] !== `</${tag}>`) continue;
    const body = lines.slice(at + 1, end);
    at = end;
    const { plugin, marks: { person, sender, question } } = of;
    const held = new Map([...given.matchAll(ATTRIBUTE)].map(([, name, value]) => [name!, unescaped(value!)]));
    const said = body.map((line) => line.replace(/^> ?/, '')).join('\n').trim(), asked = question && held.get(question.key), key = `${plugin} ${asked}`;
    if (said === '') continue;
    if (tag === question?.tag) { if (asked !== undefined) questions.set(key, said); }
    else found.push({ plugin, from: held.get(person.attribute) === person.is ? null : clipped((held.get(sender) ?? '').trim(), NAME_CHARS) || 'another agent', text: said, question: asked === undefined ? null : questions.get(key) ?? null });
  }
  return found;
}
