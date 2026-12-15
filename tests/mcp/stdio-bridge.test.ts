import { describe, expect, it } from 'bun:test';
import { isParentGone, PARENT_WATCHDOG_INTERVAL_MS, UPSTREAM_HEARTBEAT_FAILURE_THRESHOLD,
  UPSTREAM_SEND_TIMEOUT_MS, SELF_HEAL_PROBE_BACKOFFS_MS, REQUEST_RESEND_MAX_ATTEMPTS } from '@myco/mcp/stdio-bridge.js';
import { CAPTURE_SAMPLE, captureLeaks } from '../helpers/secret-corpus.ts';
import { DEPLOYMENT_SELF_HEAL_MAX_ATTEMPTS, deploymentTransport, upstreamOf } from '@myco/mcp/deployment-upstream.js';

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
    it('returns true when current ppid is 1 (orphan reparented to init)', () => {
      expect(isParentGone(42_000, 1)).toBe(true);
    });

    it('returns true when current ppid differs from initial', () => {
      expect(isParentGone(42_000, 99_999)).toBe(true);
    });

    it('returns false when current ppid still matches initial (parent alive)', () => {
      expect(isParentGone(42_000, 42_000)).toBe(false);
    });

    it('detects an orphan reparented after its agent exits', () => {
      const agentPid = 12_345;  // Claude Code (alive when bridge spawned)
      const afterAgentDies = 1; // launchd reparented us
      expect(isParentGone(agentPid, afterAgentDies)).toBe(true);
    });
  });

  describe('background-heartbeat cadence constants', () => {
    it('parent watchdog runs every 10 seconds', () => {
      expect(PARENT_WATCHDOG_INTERVAL_MS).toBe(10_000);
    });

    it('agent-death detection stays under 30 seconds', () => {
      expect(PARENT_WATCHDOG_INTERVAL_MS).toBeLessThan(30_000);
    });

    it('heartbeat threshold triggers self-heal, not bridge exit', () => {
      expect(UPSTREAM_HEARTBEAT_FAILURE_THRESHOLD).toBe(2);
    });
  });

  describe('active-send self-heal constants (Deployment)', () => {
    it('caps a single forwarded JSON-RPC message at UPSTREAM_SEND_TIMEOUT_MS', () => {
      expect(UPSTREAM_SEND_TIMEOUT_MS).toBe(30_000);
    });

    it('caps the per-message re-send loop at REQUEST_RESEND_MAX_ATTEMPTS', () => {
      expect(REQUEST_RESEND_MAX_ATTEMPTS).toBe(2);
    });

    it('caps Deployment reconnects at eight probes per self-heal attempt', () => {
      expect(DEPLOYMENT_SELF_HEAL_MAX_ATTEMPTS).toBe(8);
      expect(SELF_HEAL_PROBE_BACKOFFS_MS).toEqual([200, 500, 1_000, 2_000, 5_000]);
    });

    it('backoffs grow monotonically and cap at a sane steady-state', () => {
      for (let i = 1; i < SELF_HEAL_PROBE_BACKOFFS_MS.length; i++) {
        expect(SELF_HEAL_PROBE_BACKOFFS_MS[i]!).toBeGreaterThanOrEqual(
          SELF_HEAL_PROBE_BACKOFFS_MS[i - 1]!,
        );
      }
      expect(SELF_HEAL_PROBE_BACKOFFS_MS[SELF_HEAL_PROBE_BACKOFFS_MS.length - 1]).toBeLessThanOrEqual(10_000);
    });
  });
});
