import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readTranscriptMeta } from '@myco/hooks/transcript-meta.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-meta-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

it('reads what a conversation file says of its session, however long the line that says it', () => {
  const file = path.join(dir, 'conversation.jsonl');
  const described = { id: 'thread-1', source: { subagent: { thread_spawn: { parent_thread_id: 'lead' } } }, base_instructions: 'x'.repeat(300_000) };
  fs.writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: described })}\n${JSON.stringify({ type: 'event_msg', source: 'later' })}\n`);
  expect(readTranscriptMeta(file)).toEqual(described);
});

it('answers nothing for a file that is missing or does not begin with a record', () => {
  const file = path.join(dir, 'half.jsonl');
  fs.writeFileSync(file, '{"type":"session_meta","payl');
  expect([readTranscriptMeta(file), readTranscriptMeta(path.join(dir, 'none.jsonl'))]).toEqual([null, null]);
});
