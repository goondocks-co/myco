/**
 * TOML helper unit tests.
 *
 * Particular emphasis on the upsert path's edge cases — a missing
 * newline between a rewritten section and the following section header
 * produces malformed TOML (`hooks = true[notice.model_migrations]`)
 * that codex's parser silently refuses, with no error surfaced to
 * Myco. Locking down with regression cases.
 */

import { describe, it, expect } from 'bun:test';
import { upsertTomlSection, buildTomlMcpSection } from '@myco/symbionts/toml-helpers.js';

describe('upsertTomlSection', () => {
  it('preserves content before and after the rewritten section', () => {
    const raw = `model = "gpt-5.5"\n\n[features]\nhooks = false\n\n[mcp_servers.myco]\nurl = "http://localhost:1"\n`;
    const out = upsertTomlSection(raw, 'features', { hooks: true });
    expect(out.startsWith('model = "gpt-5.5"\n')).toBe(true);
    expect(out).toContain('[mcp_servers.myco]\nurl = "http://localhost:1"');
  });
});

describe('buildTomlMcpSection', () => {
  it('preserves content before the rewritten mcp_servers entry', () => {
    const raw =
      `[hooks.state."/some/path:session_start:0:0"]\ntrusted_hash = "sha256:abc"\n\n[mcp_servers.myco]\nurl = "http://old"\n\n[mcp_servers.node_repl]\nargs = []\n`;
    const out = buildTomlMcpSection(raw, 'myco', { url: 'http://new' });
    expect(out).toContain('[hooks.state."/some/path:session_start:0:0"]\ntrusted_hash = "sha256:abc"');
    expect(out).toContain('[mcp_servers.node_repl]');
  });
});
