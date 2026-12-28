import { describe, expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { inspectLocal, prepareLocal } from '@myco/server/local-lifecycle.js';
import { defaultSpec, installService, servicePaths } from '@myco/server/service.js';
import { fixture, plan, signIn, serve, tree, installLocalLifecycle } from './fixtures/local-lifecycle.js';
installLocalLifecycle();

describe('prepare native lifecycle', () => {
  it('keeps another home’s service and data unchanged when refusing setup', async () => {
    const f = fixture(); signIn(f);
    const other = defaultSpec(f.spec.binaryPath, f.root, 'darwin', path.join(f.root, 'another-myco'));
    installService(other, f.deps.service);
    f.platform.commands.length = 0;
    const before = tree(f.root);
    await expect(prepareLocal(f.home, plan, f.deps)).rejects.toThrow('does not belong');
    expect(tree(f.root)).toEqual(before);
    expect(f.platform.running.has(other.unit.label)).toBe(true);
  });
  it('preserves foreground serving and stored data when refusing exclusive work', async () => {
    const f = fixture(); signIn(f);
    const held = await serve(f);
    const before = tree(f.root);
    try {
      expect((await inspectLocal(f.home, f.deps)).serving).toMatchObject({ mode: 'foreground', pid: process.pid });
      await expect(prepareLocal(f.home, plan, f.deps)).rejects.toThrow(`Your Myco is running in another terminal (process ${process.pid}). Stop it there with Ctrl-C, then rerun myco server install --target local.`);
      expect(tree(f.root)).toEqual(before);
      expect(f.platform.loaded.size).toBe(0);
    } finally { await held.stop(); }
  });
  it('restores a running service when owner mint fails', async () => {
    const f = fixture(); signIn(f);
    const sqlite = new Database(f.paths.databasePath);
    sqlite.exec("CREATE TRIGGER fail_mint BEFORE INSERT ON identity_link_authorities BEGIN SELECT RAISE(ABORT, 'mint failed'); END");
    sqlite.close();
    installService(f.spec, f.deps.service);
    await expect(prepareLocal(f.home, plan, f.deps)).rejects.toThrow('mint failed');
    expect(f.platform.running.has(f.spec.unit.label)).toBe(true);
    expect((await inspectLocal(f.home, f.deps)).owner).toBe('none');
  });
  it('requires consent before stopping a service', async () => {
    const f = fixture(); signIn(f);
    installService(f.spec, f.deps.service);
    f.platform.commands.length = 0;
    await expect(prepareLocal(f.home, plan, { ...f.deps, confirmStop: async () => false })).rejects.toThrow('consent');
    expect(f.platform.commands.some(line => line.includes('unload'))).toBe(false);
  });
  it('restores the prior service when the plan requests terminal serving', async () => {
    const f = fixture(); signIn(f); installService(f.spec, f.deps.service);
    await prepareLocal(f.home, { ...plan, serve: 'terminal' }, f.deps);
    expect(f.platform.running.has(f.spec.unit.label)).toBe(true);
  });
  it('does not credit a foreground volume holder as service readiness', async () => {
    const f = fixture(); signIn(f);
    let clock = 0;
    const runner = (command: string, args: readonly string[]) => {
      const result = f.platform.runner(command, args);
      return { ...result, stdout: result.stdout?.replace(String(process.pid), '4242') };
    };
    await expect(prepareLocal(f.home, { ...plan, owner: 'skip' }, { ...f.deps,
      service: { platform: 'darwin', runner }, now: () => clock, sleep: async ms => { clock += ms; },
    })).rejects.toThrow(servicePaths(f.spec, 'darwin').errLog);
    expect(fs.existsSync(f.paths.databasePath)).toBe(true);
  });
});

