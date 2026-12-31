/**
 * What an agent's conversation file says of itself in its first line: the payload of a `session_meta` record (Codex),
 * or the record itself. Capture rules read it to tell a sub-agent's thread from a session of its own.
 */
import { conversationSlice } from '../utils/conversation-file.js';

const READ_BYTES = 131_072;
/** A first line can hold the whole of an agent's instructions; one longer than this is not read. */
const MAX_FIRST_LINE_BYTES = 1_048_576;
const NEWLINE = 0x0a;

function firstLine(file: string): string {
  let read = Buffer.alloc(0);
  for (;;) {
    const part = conversationSlice(file, read.length, READ_BYTES);
    const end = part.indexOf(NEWLINE);
    read = Buffer.concat([read, end < 0 ? part : part.subarray(0, end)]);
    if (end >= 0 || part.length < READ_BYTES || read.length >= MAX_FIRST_LINE_BYTES) return read.toString('utf-8');
  }
}

/** The file's own description of its session, or null where it cannot be read. */
export function readTranscriptMeta(transcriptPath: string): Record<string, unknown> | null {
  try {
    const record = JSON.parse(firstLine(transcriptPath)) as { type?: unknown; payload?: unknown } | null;
    const meta = record?.type === 'session_meta' ? record.payload : record;
    return typeof meta === 'object' && meta !== null ? meta as Record<string, unknown> : null;
  } catch { return null; }
}
