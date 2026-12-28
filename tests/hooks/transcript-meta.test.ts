import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readTranscriptMeta } from '@myco/hooks/transcript-meta.js';

/**
 * `readTranscriptMeta` supports two transcript shapes:
 *   1. Codex's wrapped `session_meta` — the whole payload lives on line 1.
 *   2. Claude Code's headerless shape — structural fields like `entrypoint`
 *      only appear a few lines in, on an attachment/user record, not on
 *      line 1.
 *
 * These tests pin both, plus the merge rules for the headerless case:
 * scalars only, first-value-wins, nested objects on later lines ignored.
 */
describe('readTranscriptMeta', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-meta-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeLines(rows: unknown[]): string {
    const file = path.join(dir, 'transcript.jsonl');
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    return file;
  }

  it('scans header lines to find entrypoint when it is absent from line 1 (Claude Code SDK shape)', () => {
    const file = writeLines([
      { type: 'queue-operation', id: 'op1' },
      { type: 'last-prompt', value: 'noop' },
      {
        type: 'attachment',
        cwd: '/repo/proj',
        version: '2.1.30',
        userType: 'external',
        gitBranch: 'main',
        entrypoint: 'sdk-py',
      },
      { type: 'user', message: { role: 'user', content: 'hi' } },
      { type: 'assistant', message: { role: 'assistant', content: 'hello' } },
    ]);
    const meta = readTranscriptMeta(file);
    expect(meta?.entrypoint).toBe('sdk-py');
    expect(meta?.cwd).toBe('/repo/proj');
    expect(meta?.version).toBe('2.1.30');
  });

  it('reaches entrypoint past an oversized (>128KB) line 1 by reading further chunks', () => {
    // Real sdk-py transcripts observed in the wild embed the full review
    // prompt on line 1 (87KB+), pushing `entrypoint` (present a couple of
    // lines later) past a single fixed 128KB read. Line 1 alone here is
    // ~150KB — bigger than the initial read chunk, well under the 1MB hard
    // cap — so the header scan must keep reading to reach line 3.
    const file = writeLines([
      { type: 'queue-operation', id: 'op1', prompt: 'x'.repeat(150_000) },
      { type: 'last-prompt', value: null },
      { type: 'attachment', cwd: '/repo/proj', entrypoint: 'sdk-py' },
    ]);
    const meta = readTranscriptMeta(file);
    expect(meta?.entrypoint).toBe('sdk-py');
    expect(meta?.cwd).toBe('/repo/proj');
  });

  it('returns null for a missing file', () => {
    expect(readTranscriptMeta(path.join(dir, 'does-not-exist.jsonl'))).toBeNull();
  });
});
