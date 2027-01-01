/**
 * The messages a tool brought into a session, from the tags its plugin marks them with. They come in text a hook or the
 * harness adds, among the tool's own words to the agent; only what stands inside the tags is anybody's message.
 */
import type { PluginManifest } from './contract.js';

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

/** The tag each tool puts around a message begins with its plugin's id. */
const OPENING = /^<([a-z][a-z0-9-]*)-(message|question)((?: [a-z]+="[^"<>]*")*)>$/;
const ATTRIBUTE = / ([a-z]+)="([^"]*)"/g;
const ENTITIES: Readonly<Record<string, string>> = { '&quot;': '"', '&#39;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' };
const NAME_CHARS = 80;
/**
 * What a background command or another agent reports stands inside these, and a tag in there is quoted, not delivered.
 * A report may itself hold the closing tag, so all up to the last one counts as reported, and all of an unclosed one.
 */
const REPORTS = /^[ \t]*<(task-notification|subagent_notification)(?:\s[^>]*)?>(?:[\s\S]*<\/\1>|[\s\S]*)/gm;

/** Whether a text may hold a message of some tool, whichever plugins there are. */
export const mayHoldMessage = (text: string): boolean => /^<[a-z][a-z0-9-]*-message(?: [a-z]+="[^"<>]*")*>$/m.test(text);

/** The beginning of a text, never half a character at its end. */
export const clipped = (text: string, chars: number): string => text.slice(0, chars).replace(/[\uD800-\uDBFF]$/, '');
const unescaped = (value: string): string => value.replace(/&(?:quot|#39|lt|gt|amp);/g, (entity) => ENTITIES[entity]!);

/** The messages of these plugins' tools, in order. A tag counts alone on its line, and with every line up to its end quoted with `>`. */
export function messagesIn(text: string, plugins: readonly PluginManifest[]): PluginMessage[] {
  const marked = new Set(plugins.filter(({ messages }) => messages === true).map(({ id }) => id));
  if (marked.size === 0 || !mayHoldMessage(text)) return [];
  const lines = text.replace(REPORTS, '').split(/\r?\n/);
  const questions = new Map<string, string>(), found: PluginMessage[] = [];
  for (let at = 0; at < lines.length; at++) {
    const [, plugin = '', part = '', given = ''] = OPENING.exec(lines[at]!) ?? [];
    if (!marked.has(plugin)) continue;
    const end = lines.indexOf(`</${plugin}-${part}>`, at + 1), body = lines.slice(at + 1, end);
    if (end < 0 || !body.every((line) => line.startsWith('>'))) continue;
    at = end;
    const { id = '', from, name = '' } = Object.fromEntries([...given.matchAll(ATTRIBUTE)].map(([, key, value]) => [key!, unescaped(value!)]));
    const said = body.map((line) => line.replace(/^> ?/, '')).join('\n').trim(), key = `${plugin} ${id}`;
    if (said === '') continue;
    if (part === 'question') questions.set(key, said);
    else found.push({ plugin, from: from === 'person' ? null : clipped(name.trim(), NAME_CHARS) || 'another agent', text: said, question: questions.get(key) ?? null });
  }
  return found;
}
