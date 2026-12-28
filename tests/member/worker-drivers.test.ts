/** Which harnesses a runner offers, and where a run's credential is written. */
import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, existsSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARNESSES, offerable } from '@myco/runner/harnesses.js';
import { offerOf } from '@myco/runner/detect.js';
import { discardRunDir, MCP_SERVER_NAME, RUN_INSTRUCTIONS_FILES, writeRunDir } from '@myco/runner/mcp-config.js';
import { PROJECT_HEADER, PROTOCOL_HEADER } from '@myco/member/constants.js';
import { HARNESS_CREDENTIALS } from '@goondocks/myco-shared/harness-providers';

const CONNECTION = { serverUrl: 'https://deployment.example', projectId: 'proj_1', runToken: 'tok_run_secret_value' };

describe('the harness manifest', () => {
  it('offers no harness a run cannot be held on, whatever detection finds logged in', () => {
    const detected = HARNESSES.map((h) => ({ id: h.id, installed: true, authenticated: true }));
    const offer = offerOf(detected);
    expect({ offered: offer.offered.map((h) => h.id), withheld: offer.withheld }).toEqual({
      offered: ['claude-code', 'codex', 'opencode'],
      withheld: ['antigravity'],
    });
    expect(HARNESSES.filter((h) => !offerable(h)).map((h) => h.id)).toEqual(['antigravity']);
    // A harness that is not logged in is not offered, and is not reported as withheld either.
    expect(offerOf([{ id: 'antigravity', installed: true, authenticated: false }]).withheld).toEqual([]);
  });
});

describe('the run credential', () => {
  it('gives each agent the key of its own provider, from its own slot', () => {
    expect(Object.fromEntries(Object.entries(HARNESS_CREDENTIALS).map(([id, held]) => [id, [held.provider, held.slot]]))).toEqual({
      'claude-code': ['anthropic', 'anthropic'], codex: ['openai', 'codex'], opencode: ['anthropic', 'anthropic'], antigravity: ['google', null],
    });
    expect(Object.keys(HARNESS_CREDENTIALS).sort()).toEqual(HARNESSES.map((harness) => harness.id).sort());
  });

  it('reaches the run\'s own configuration file and nothing else, readable only by the worker', () => {
    const root = mkdtempSync(join(tmpdir(), 'myco-worker-'));
    const { scratchDir, mcpConfigPath } = writeRunDir(root, 'run_1', CONNECTION);
    const written = readFileSync(mcpConfigPath, 'utf8');
    expect(written).toContain(CONNECTION.runToken);
    expect(JSON.parse(written)).toEqual({
      mcpServers: {
        [MCP_SERVER_NAME]: {
          type: 'http',
          alwaysLoad: true,
          url: 'https://deployment.example/mcp',
          headers: {
            authorization: `Bearer ${CONNECTION.runToken}`,
            [PROTOCOL_HEADER]: '1',
            [PROJECT_HEADER]: 'proj_1',
          },
        },
      },
    });
    // A claim that hands no standing rules leaves no instructions file behind.
    for (const name of RUN_INSTRUCTIONS_FILES) expect(existsSync(join(scratchDir, name))).toBe(false);
    discardRunDir(scratchDir);
    expect(existsSync(scratchDir)).toBe(false);
  });
});
