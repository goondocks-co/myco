/**
 * The distributable plugin bundle and the marketplace that lists it.
 *
 * One directory carries every client's manifest over one skills tree, so the
 * thing that can go wrong is not a malformed file — the generator emits JSON —
 * but a manifest that disagrees with its siblings, or one that references a
 * configuration value nothing declares. Both are checked here against the spec
 * the emitters share, never against a value restated in this file.
 *
 * What no gate here can prove is that a client ACCEPTS the manifest. Parsing
 * JSON is not acceptance, and four of the five clients have no local validator.
 * Acceptance is recorded per client, by hand, in the pull request.
 */
import { describe, expect, it } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { ACCESS_KEY_KEY, MCP_PATH, MCP_SERVER_NAME, PLUGIN_NAME } from '@myco/plugins/spec.js';
import { CLIENTS } from '../../packages/myco/scripts/gen-plugin-bundle.js';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BUNDLE = path.join(REPO_ROOT, 'plugins', PLUGIN_NAME);

const readJson = (rel: string): Record<string, unknown> =>
  JSON.parse(fs.readFileSync(path.join(BUNDLE, rel), 'utf-8')) as Record<string, unknown>;
const MCP_FILES = [...new Set(CLIENTS.map((c) => c.mcpPath))];

describe('the plugin bundle', () => {
  it('registers the MCP entry under the name every client uses, at the deployment endpoint', () => {
    for (const rel of MCP_FILES) {
      const doc = readJson(rel);
      const servers = (doc.servers ?? doc.mcpServers) as Record<string, { url?: string; serverUrl?: string }>;
      const entry = servers[MCP_SERVER_NAME];
      expect({ rel, present: entry !== undefined }).toEqual({ rel, present: true });
      const url = entry.url ?? entry.serverUrl ?? '';
      expect({ rel, endsWith: url.endsWith(MCP_PATH) }).toEqual({ rel, endsWith: true });
    }
  });

  it('sends the access key on every MCP entry', () => {
    // An entry carrying the URL and no credential authenticates as nobody. It
    // fails at first call, in the client, with nothing in this repository to
    // show why.
    for (const client of CLIENTS) {
      const body = fs.readFileSync(path.join(BUNDLE, client.mcpPath), 'utf-8');
      expect({ client: client.id, carriesKey: body.includes(client.dialect(ACCESS_KEY_KEY)) }).toEqual({
        client: client.id,
        carriesKey: true,
      });
      expect({ client: client.id, authorized: /Authorization/.test(body) }).toEqual({ client: client.id, authorized: true });
    }
  });
});

describe('the marketplace manifest', () => {
  const marketplace = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, '.claude-plugin/marketplace.json'), 'utf-8'),
  ) as { plugins: Array<{ name: string; source: string }> };

  it('lists the bundle at a source path that resolves', () => {
    expect(marketplace.plugins.map((p) => p.name)).toEqual([PLUGIN_NAME]);
    for (const plugin of marketplace.plugins) {
      expect(fs.existsSync(path.resolve(REPO_ROOT, plugin.source))).toBe(true);
    }
  });
});
