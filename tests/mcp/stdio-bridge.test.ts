import { describe, expect, it } from 'bun:test';
import { isParentGone } from '@myco/mcp/stdio-bridge.js';
import { CAPTURE_SAMPLE, captureLeaks } from '../helpers/secret-corpus.ts';
import { deploymentTransport, upstreamOf } from '@myco/mcp/deployment-upstream.js';

describe('mcp stdio-bridge lifecycle gates', () => {
  it('masks a save before the bridge delivers the tool call', async () => {
    const token = 'z'.repeat(43);
    const upstream = upstreamOf({ serverUrl: 'https://member.invalid', projectId: 'proj_1', token, source: 'env' }, 'env', process.env.MYCO_HOME!);
    let received = '';
    const bridge = deploymentTransport(upstream, {}, async (input, init) => {
      received = await new Request(input, init).text();
      return new Response(null, { status: 202 });
    });
    await bridge.start();
    try {
      await bridge.send({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'myco_spores', arguments: { op: 'save', content: CAPTURE_SAMPLE + '\n' + token } } });
    } finally { await bridge.close(); }
    expect(JSON.parse(received).params.arguments.content).toStartWith('output\n');
    expect(captureLeaks(received)).toEqual([]);
    expect(received).not.toContain(token);
  });

  describe('isParentGone predicate', () => {
    it('detects an orphan reparented after its agent exits', () => {
      const agentPid = 12_345;  // Claude Code (alive when bridge spawned)
      const afterAgentDies = 1; // launchd reparented us
      expect(isParentGone(agentPid, afterAgentDies)).toBe(true);
    });
  });
});
