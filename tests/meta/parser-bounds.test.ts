import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { responseBound } from '@myco-server-worker/ingest/parsers/index.js';
import { MAX_ID_CHARS, MAX_PAYLOAD_BYTES } from '@myco-server-worker/ingest/envelope.js';
import { kindSpec } from '@myco-server-worker/ingest/kinds.js';
import { utf8 } from '@myco-server-worker/hash.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('a reply longer than one response holds', () => {
  const TEXT_CHARS = (() => {
    const bound = kindSpec('response')?.fields.text.bound;
    if (bound?.type !== 'string') throw new Error('no string bound on response.text');
    return bound.max;
  })();

  it('reads its bounds from the catalogue and the envelope, and the parsers name no number of their own', () => {
    expect(responseBound()).toEqual({
      chars: TEXT_CHARS,
      bytes: MAX_PAYLOAD_BYTES - utf8(JSON.stringify({ responseId: 'x'.repeat(MAX_ID_CHARS), promptId: 'x'.repeat(MAX_ID_CHARS), text: '' })).byteLength,
    });
    const dir = path.join(REPO_ROOT, 'packages', 'myco-server', 'src', 'ingest', 'parsers');
    for (const file of fs.readdirSync(dir)) expect({ file, cap: /262[_,]?144|256 \* 1024/.test(fs.readFileSync(path.join(dir, file), 'utf8')) }).toEqual({ file, cap: false });
  });
});
