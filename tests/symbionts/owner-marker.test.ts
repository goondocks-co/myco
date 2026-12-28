import { describe, expect, it } from 'bun:test';
import { isMycoHookCommand, MYCO_MANAGED_MARKER } from '../../packages/myco/src/symbionts/install-helpers.js';

// Earlier installs stamped a `_meta.owner: myco` marker on every group as
// a redundant identity signal. The marker broke strict-schema agents
// (Windsurf silently rejects entries with unknown fields), so it was
// retired. Ownership is now identified solely by the canonical launcher
// path embedded in the command — the only signal that ever needed to
// exist. These tests cover the surviving behavior.

describe('Myco hook ownership — canonical launcher-path detection', () => {
  describe('isMycoHookCommand — strict canonical-path scan', () => {
    it('does not false-positive on a user wrapper that invokes Myco from a non-canonical path', () => {
      // The user owns this hook; Myco must NEVER strip it on reinstall.
      // Canonical launcher paths are unique to Myco — third-party tenants
      // have no reason to call them — so a substring match is the
      // authoritative ownership signal.
      expect(isMycoHookCommand('node /opt/my-wrappers/launcher.cjs --symbiont workerA')).toBe(false);
    });
  });

  describe('isMycoHookCommand — --myco-managed marker (direct-binary form)', () => {
    it('recognizes a command carrying the --myco-managed marker regardless of binary path', () => {
      // The direct-binary hook form invokes a build-specific path (dogfood /
      // prod / worktree), so the marker — not the path — is the ownership
      // signal. Any binary path plus the marker is Myco-owned.
      expect(isMycoHookCommand('/some/build/myco-cli hook stop --symbiont claude-code --myco-managed')).toBe(true);
      expect(isMycoHookCommand(`/opt/dogfood/myco hook session-start --symbiont cursor ${MYCO_MANAGED_MARKER}`)).toBe(true);
    });
  });
});
