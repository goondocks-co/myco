import { describe, it, expect } from 'bun:test';
import { parseEnvelope as parse, MAX_PAYLOAD_DEPTH } from '@myco-server-worker/ingest/envelope.js';
import { MAX_CLOCK_SKEW_MS } from '@myco-server-worker/constants.js';
import { envelope } from './helpers/fixtures.js';

const NOW = 1_000_000;
const parseEnvelope = (input: unknown, now = NOW) => parse(input, now);
const good = envelope();

describe('envelope', () => {
  it('refuses any field it does not store, naming it', () => {
    for (const extra of ['machineId', 'projectId', 'tokenId', 'attachments', 'transport']) {
      const p = parseEnvelope({ ...good, [extra]: 'x' });
      expect(p.ok).toBe(false);
      if (!p.ok) expect(p.reason).toBe(`unknown field ${extra}`);
    }
    expect(parseEnvelope([good]).ok).toBe(false);
  });

  it('refuses a payload nested past the depth ceiling', () => {
    let deep: unknown = 'leaf';
    for (let i = 0; i <= MAX_PAYLOAD_DEPTH; i++) deep = [deep];
    const p = parseEnvelope({ ...good, payload: deep });
    expect(p.ok).toBe(false);
    if (!p.ok) expect(p.reason).toContain('nesting');
    let fine: unknown = 'leaf';
    for (let i = 0; i < MAX_PAYLOAD_DEPTH; i++) fine = [fine];
    expect(parseEnvelope({ ...good, payload: fine }).ok).toBe(true);
  });

  it('refuses a createdAt further ahead of the server clock than the skew bound, and accepts one at the bound', () => {
    expect(parseEnvelope({ ...good, createdAt: NOW + MAX_CLOCK_SKEW_MS }).ok).toBe(true);
    const ahead = parseEnvelope({ ...good, createdAt: NOW + MAX_CLOCK_SKEW_MS + 1 });
    expect(ahead).toEqual({ ok: false, reason: `createdAt is more than ${MAX_CLOCK_SKEW_MS} ms ahead of the server clock`, classifier: 'clock_skew' });
  });
});
