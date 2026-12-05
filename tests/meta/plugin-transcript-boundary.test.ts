import { describe, it, expect } from 'bun:test';
import { BUNDLED_MANIFESTS } from '@myco/symbionts/manifests.generated.js';
import { pluginSource, pluginTestEnv, snippetModule } from '../support/plugin-snippet.js';
import { TOOL_DEFINITIONS } from '@myco-server-worker/mcp/definitions.js';



const NATIVE_PLUGIN_AGENTS = ['cline', 'opencode', 'pi'] as const;

describe('pi tool registration', () => {
  const source = pluginSource('pi');

  /**
   * Pi has no MCP, so its tools are registered natively. They are enumerated
   * from the binary rather than declared here: a schema written in the template
   * is a third copy the server/member parity gate cannot see, and since #1183
   * the Deployment refuses an argument its schema does not declare — so a
   * drifted copy fails at call time, by name.
   */
  it('enumerates tools from the binary instead of declaring them', () => {
    expect(source).toContain('"tool", "list", "--json"');
    expect(source).toContain('pi.registerTool(');
  });

  it('spells no served tool name, so no schema can drift from the catalogue', () => {
    // Names come from the catalogue the Deployment serves, never spelled here.
    const named = TOOL_DEFINITIONS.map((tool) => tool.name).filter((name) => source.includes(name));
    expect(named).toEqual([]);
  });
});

describe('the hook a plugin runs', () => {
  it('names the plugin\'s own harness, as its manifest names it', () => {
    const manifests = new Set(BUNDLED_MANIFESTS.map((m) => m.name));
    for (const agent of NATIVE_PLUGIN_AGENTS) {
      // The harness each shipped plugin passes for itself.
      const named = /^const AGENT = "([^"]+)";$/m.exec(pluginSource(agent))?.[1];
      expect({ agent, named, manifest: named !== undefined && manifests.has(named) }).toEqual({ agent, named: agent, manifest: true });
      const spawns: { args: string[] }[] = [];
      snippetModule(pluginTestEnv(), spawns).runMycoHook('/repo', named!, `ses_${agent}`, 'session-start', {});
      const args = spawns[0]?.args ?? [];
      const at = args.indexOf('--symbiont');
      expect({ agent, symbiont: at >= 0 ? args.slice(at, at + 2) : null, credential: args.includes('--credential') })
        .toEqual({ agent, symbiont: ['--symbiont', agent], credential: true });
    }
  });
});
