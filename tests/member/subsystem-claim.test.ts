import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { claimSubsystem, releaseSubsystemClaim, isClaimedByPeer, SYMBIONT_CONFIG_SUBSYSTEM } from '@myco/member/subsystem-claim.js';
import { daemonIdentity } from '@myco/paths/ids.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe('subsystem-claim', () => {
  let claimsHome: string;
  // Two home identities standing in for the production install and a dogfood
  // install sharing one machine's claims area.
  let prodOwner: string;
  let dogfoodOwner: string;

  beforeEach(() => {
    claimsHome = makeTmpDir('myco-claim-');
    prodOwner = daemonIdentity(path.join(os.homedir(), '.myco'));
    dogfoodOwner = daemonIdentity(path.join(os.homedir(), '.myco-dev'));
  });

  it('a claim by a different home defers the peer', () => {
    claimSubsystem(SYMBIONT_CONFIG_SUBSYSTEM, dogfoodOwner, { claimsHome, pid: 4242 });
    expect(isClaimedByPeer(SYMBIONT_CONFIG_SUBSYSTEM, prodOwner, { claimsHome })).toBe(true);
  });

  it('only the owner home can release a claim', () => {
    claimSubsystem(SYMBIONT_CONFIG_SUBSYSTEM, dogfoodOwner, { claimsHome, pid: 4242 });

    // A peer cannot release the dogfood daemon's claim.
    releaseSubsystemClaim(SYMBIONT_CONFIG_SUBSYSTEM, prodOwner, { claimsHome });
    expect(isClaimedByPeer(SYMBIONT_CONFIG_SUBSYSTEM, prodOwner, { claimsHome })).toBe(true);

    // The owner releases it → free.
    releaseSubsystemClaim(SYMBIONT_CONFIG_SUBSYSTEM, dogfoodOwner, { claimsHome });
    expect(isClaimedByPeer(SYMBIONT_CONFIG_SUBSYSTEM, prodOwner, { claimsHome })).toBe(false);
  });
});
