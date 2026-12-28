import { describe, it, expect } from 'bun:test';

import { BUNDLED_MANIFESTS } from '@myco/symbionts/manifests.generated.js';
const manifests = [...BUNDLED_MANIFESTS];

describe('manifest transcript discovery', () => {
  it('declares who prunes every store it discovers, so nothing deletes a harness\'s own history by default', () => {
    // The default is `harness`: a store Myco did not write is the user's own
    // history and the member never deletes it. Only an agent whose plugin
    // writes the transcript declares `member`, and that declaration is what
    // the pruner's safety gate reads.
    const undeclared = manifests
      .filter((m) => m.capture?.transcriptDiscovery)
      .filter((m) => m.capture?.transcriptDiscovery?.retention === undefined)
      .map((m) => m.name);

    expect(undeclared).toEqual([]);
  });
});
