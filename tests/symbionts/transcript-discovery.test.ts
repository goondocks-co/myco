import { transcriptDiscovery } from '../helpers/symbiont-manifest.js';
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { enumerateTranscripts, resolveTranscriptPath } from '@myco/symbionts/transcript-discovery.js';

/**
 * Covers the generic resolver that replaced the per-adapter `findCodexTranscript`
 * and `findAntigravityTranscript` finders. The scenarios are carried over from
 * those tests so the layouts they protected stay protected.
 */
describe('transcript discovery — lookup', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-discovery-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Codex layout: sessions/YYYY/MM/DD/rollout-<ts>-<sessionId>.jsonl */
  function codexDiscovery() {
    return transcriptDiscovery({
      roots: [path.join(tmpDir, 'sessions')],
      patterns: ['*/*/*/rollout-*-{sessionId}.jsonl'],
      sessionIdPattern: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
    });
  }

  function plantCodex(sessionId: string, y = '2026', m = '04', d = '12'): string {
    const dir = path.join(tmpDir, 'sessions', y, m, d);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `rollout-${y}-${m}-${d}T17-30-04-${sessionId}.jsonl`);
    fs.writeFileSync(file, '{}');
    return file;
  }

  it('finds a transcript in a nested YYYY/MM/DD directory behind a rollout prefix', () => {
    const sessionId = '019d839a-0c22-7072-97fa-3d1b16910b0d';
    const planted = plantCodex(sessionId);
    expect(resolveTranscriptPath(codexDiscovery(), sessionId)).toBe(planted);
  });

  describe('enumeration', () => {
    it('recovers the full session id when a wildcard abuts it', () => {
      // Regression: the timestamp and the id are both dash-delimited, so
      // without `sessionIdPattern` the split lands mid-id and yields only the
      // trailing group.
      const sessionId = '019ab0f0-dd3c-78e3-b654-7739a771d9d5';
      const planted = plantCodex(sessionId);
      expect(enumerateTranscripts(codexDiscovery())).toEqual([{ sessionId, filePath: planted }]);
    });

    it('keeps identical session ids in separate member destinations', () => {
      const root = path.join(tmpDir, 'member', 'transcripts');
      const id = 'shared-session';
      const files = ['1111111111111111', '2222222222222222'].map((deployment) => {
        const dir = path.join(root, deployment, 'proj_same', 'opencode');
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${id}.jsonl`);
        fs.writeFileSync(file, '{}');
        return file;
      });
      const discovery = transcriptDiscovery({
        roots: [root], patterns: ['*/*/opencode/{sessionId}.jsonl'], retention: 'member',
      });
      expect(enumerateTranscripts(discovery).map((item) => item.filePath).sort()).toEqual(files.sort());
    });
  });
});
