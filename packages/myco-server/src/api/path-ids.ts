/**
 * The ids a path names. Ingest and the claim route admit any non-empty id within its record's bound, so one may carry
 * spaces, `/`, `%`, `#` or any script, and its segment arrives percent-encoded. The route table decodes each once, as it
 * matches, so the decision and the handler look the same record up; nothing after it decodes again.
 */
import { MAX_ID_CHARS } from '@goondocks/myco-shared/member-protocol';

/** The longest id a run, a spore, a curation or a processed body has, in characters. */
const RECORD_ID_CHARS = 192;
/** Percent-encoding writes a character of three UTF-8 bytes as nine. */
const ENCODED_CHARS = 9;

/** One path segment that names an id, as it is written: long enough for the longest id in any script. */
export const ID_SEGMENT = `[^/]{1,${RECORD_ID_CHARS * ENCODED_CHARS}}`;

/** The path parameters that name an id, with each one's longest. The others hold to a grammar that needs no encoding. */
const ID_CHARS: Readonly<Record<string, number>> = {
  sessionId: MAX_ID_CHARS, runId: RECORD_ID_CHARS, sporeId: RECORD_ID_CHARS, unitId: RECORD_ID_CHARS, jobId: RECORD_ID_CHARS, id: RECORD_ID_CHARS,
};

function decoded(segment: string, chars: number): string | null {
  let id: string;
  try { id = decodeURIComponent(segment); } catch { return null; }
  return id.length <= chars ? id : null;
}

/** A path's parameters with their ids decoded. `named` is false where a segment names no id a record can have, and its parameter is left out. */
export function pathParams(segments: Readonly<Record<string, string>>): { params: Record<string, string>; named: boolean } {
  const params: Record<string, string> = {};
  let named = true;
  for (const [name, segment] of Object.entries(segments)) {
    const chars = ID_CHARS[name];
    const value = chars === undefined ? segment : decoded(segment, chars);
    if (value === null) named = false; else params[name] = value;
  }
  return { params, named };
}
