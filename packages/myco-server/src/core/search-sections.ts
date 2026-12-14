import { SEARCH_QUERY_MAX_CHARS } from '@goondocks/myco-shared/search-types';
import { sha256Hex } from '../hash.js';
import type { Passage } from '../db/search/sections.js';

/** A page of section text, including JSON escapes, fits in a hosted bound value. */
const PAGE_CHARS = 48_000;
/** Each inserted section also maintains its vector revision and model queues. */
const PAGE_SECTIONS = 16;

/** Markdown headings outside fenced code. An unheaded plan has a single passage, its plan document. */
export async function planSections(plan: string, title: string | null, text: string): Promise<Passage[][]> {
  const pages: Passage[][] = [];
  let size = 0;
  let heading = title ?? 'Plan';
  let start = 0;
  let fence: string | undefined;
  let headed = false;
  const seen = new Map<string, number>();
  const add = async (end: number) => {
    const body = text.slice(start, end).trim();
    if (!body) return;
    const hash = await sha256Hex(JSON.stringify([plan, title, heading, body]));
    const occurrence = seen.get(hash) ?? 0;
    seen.set(hash, occurrence + 1);
    const section = `${hash}:${occurrence}`;
    for (let offset = 0; offset < body.length;) {
      let next = Math.min(body.length, offset + PAGE_CHARS);
      if (next < body.length && /[\uDC00-\uDFFF]/.test(body[next]!)) next--;
      const passage = body.slice(offset, next);
      if (!pages.length || pages.at(-1)!.length >= PAGE_SECTIONS || size + passage.length + heading.length > PAGE_CHARS) { pages.push([]); size = 0; }
      pages.at(-1)!.push({ section, key: offset === 0 ? section : `${section}/${offset}`, heading, body: passage });
      size += passage.length + heading.length + hash.length;
      if (next === body.length) break;
      offset = next - SEARCH_QUERY_MAX_CHARS;
      if (/[\uDC00-\uDFFF]/.test(body[offset]!)) offset--;
    }
  };
  for (const line of text.matchAll(/^(.*)$/gm)) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line[0])?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length && line[0].trim() === marker) fence = undefined;
      continue;
    }
    const match = !fence && /^ {0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line[0]);
    if (!match) continue;
    await add(line.index);
    headed = true;
    heading = match[1]!;
    start = line.index + line[0].length;
  }
  if (headed) await add(text.length);
  return pages;
}
