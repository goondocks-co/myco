import { deploymentVolume } from '../helpers/deployment-volume.js';
import { describe, expect, it } from 'bun:test';
import {
  LOOPBACK_V4,
  LOOPBACK_V6,
  LoopbackContractError,
  assertLoopbackLiteral,
  assertBothLoopbackFamiliesBound,
  isAllowedLoopbackHost,
} from '@myco-server-worker/platform/bun/loopback.js';

describe('condition 1 — a loopback literal, never the name', () => {
  it("refuses the name 'localhost'", () => {
    let thrown: LoopbackContractError | null = null;
    try { assertLoopbackLiteral('localhost'); } catch (err) { thrown = err as LoopbackContractError; }

    expect(thrown?.condition).toBe('loopback-literal');
  });

  it('refuses a routable address', () => {
    expect(() => assertLoopbackLiteral('0.0.0.0')).toThrow(LoopbackContractError);
    expect(() => assertLoopbackLiteral('192.168.1.10')).toThrow(LoopbackContractError);
  });
});

describe('condition 2 — both loopback families, or refuse to start', () => {
  it('refuses when only IPv4 bound — this is the #835 hijack', () => {
    let thrown: LoopbackContractError | null = null;
    try { assertBothLoopbackFamiliesBound([LOOPBACK_V4]); } catch (e) { thrown = e as LoopbackContractError; }

    expect(thrown?.condition).toBe('both-families-bound');
    expect(thrown?.message).toContain(LOOPBACK_V6);
  });
});

describe('condition 3 — Host-header allowlist', () => {
  it('refuses a mismatched port', () => {
    expect(isAllowedLoopbackHost('127.0.0.1:9999', 8787)).toBe(false);
  });
});

describe('serve() enforces the contract at startup', () => {
  it('admits the configured public loopback authority across a mapped container port', async () => {
    const { serve } = await import('@myco-server-worker/entry/bun.js');
    const started = await serve({ ...deploymentVolume(), sourceFrom: 'socket', bind: 'all', port: 0, origin: 'http://127.0.0.1:9000', wakeLoop: false });
    try {
      for (const [host, status] of [['127.0.0.1:9000', 200], ['127.0.0.1:9001', 421], ['evil.example:9000', 421], [`127.0.0.1:${started.port}`, 421]] as const) {
        expect((await fetch(`http://127.0.0.1:${started.port}/health`, { headers: { host } })).status).toBe(status);
      }
    } finally { await started.stop(); }
  });

  it('binds BOTH loopback families and refuses a foreign Host', async () => {
    const { serve } = await import('@myco-server-worker/entry/bun.js');

    const started = await serve({ ...deploymentVolume(), sourceFrom: 'socket', port: 0, origin: 'https://public.example' });
    try {
      // Both families answer. A half-bound surface is what #835 was.
      for (const authority of [`127.0.0.1:${started.port}`, `[::1]:${started.port}`]) {
        const res = await fetch(`http://${authority}/health`, { headers: { host: authority } });
        expect(res.status).not.toBe(421);
      }
      expect((await fetch(`http://127.0.0.1:${started.port}/health`, { headers: { host: '127.0.0.1' } })).status).toBe(200);

      // A foreign Host is refused even though the socket itself is loopback.
      const rebound = await fetch(`http://127.0.0.1:${started.port}/health`, {
        headers: { host: 'evil.example.com' },
      });
      expect(rebound.status).toBe(421);
    } finally {
      await started.stop();
    }
  });
});

describe('bind mode reconciles the contract with a network namespace', () => {
  it("bind 'all' still refuses a foreign Host — the namespace is not the only guard", async () => {
    const { serve } = await import('@myco-server-worker/entry/bun.js');
    const started = await serve({ ...deploymentVolume(), sourceFrom: 'socket', port: 0, bind: 'all' });
    try {
      const ok = await fetch(`http://127.0.0.1:${started.port}/health`, {
        headers: { host: `127.0.0.1:${started.port}` },
      });
      expect(ok.status).toBe(200);

      // Published ports reach eth0, so the socket admits addresses the Host
      // allowlist must still reject.
      const rebound = await fetch(`http://127.0.0.1:${started.port}/health`, {
        headers: { host: 'evil.example.com' },
      });
      expect(rebound.status).toBe(421);
    } finally {
      await started.stop();
    }
  });

  it("bind 'all' does not weaken the refusal of the NAME", async () => {
    const { serve } = await import('@myco-server-worker/entry/bun.js');
    const started = await serve({ ...deploymentVolume(), sourceFrom: 'socket', port: 0, bind: 'all' });
    try {
      const res = await fetch(`http://127.0.0.1:${started.port}/health`, {
        headers: { host: `localhost:${started.port}` },
      });
      expect(res.status).toBe(421);
    } finally {
      await started.stop();
    }
  });
});
