import { describe, it, expect } from 'bun:test';
import { TEMPLATE_SOURCE, extractFunction } from '../support/pi-binary-template.js';

describe('Pi template resolution order', () => {
  const resolver = extractFunction(TEMPLATE_SOURCE, 'resolveMycoBinary');

  it('project pin, machine pin, managed binary, bare name — in that order', () => {
    const projectPinAt = resolver.indexOf('".myco", "runtime.command"');
    const machinePinAt = resolver.indexOf('join(home, "runtime.command")');
    const managedAt = resolver.indexOf('managedBinaryPath(home)');
    const bareAt = resolver.indexOf('"myco.exe" : "myco"');
    expect(projectPinAt).toBeGreaterThan(-1);
    expect(machinePinAt).toBeGreaterThan(projectPinAt);
    expect(managedAt).toBeGreaterThan(machinePinAt);
    expect(bareAt).toBeGreaterThan(managedAt);
  });

  it('every pin read is trust-checked and both lookups share one home', () => {
    expect(resolver).not.toContain('readRuntimePin');
    expect(resolver.match(/readTrustedPin\(/g)?.length).toBe(2);
    // One directory-aware home feeds the machine pin AND the managed lookup.
    expect(resolver).toContain('const home = resolveMycoHome(directory);');
  });

  it('the managed candidate is gated on executability, not existence', () => {
    expect(resolver).toContain('isRunnableBinary(managed)');
  });
});
