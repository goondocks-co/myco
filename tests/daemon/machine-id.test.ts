/**
 * Tests for machine identity generation.
 *
 * Post-global-install: `getMachineId()` resolves from `~/.myco/machine_id`
 * (one identity per machine, shared across all Groves and projects). Tests
 * override `MYCO_HOME` to point at a tmp dir so the real user home isn't
 * touched.
 */

import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMachineId } from '@myco/machine-id.js';

/** Create an isolated MYCO_HOME so the test doesn't depend on or mutate `~/.myco`. */
function makeTmpHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'myco-test-machine-id-'));
}

describe('machine-id', () => {

  describe('getMachineId()', () => {
    let tmpHome: string;
    let priorEnv: string | undefined;

    beforeEach(() => {
      tmpHome = makeTmpHome();
      priorEnv = process.env.MYCO_HOME;
      process.env.MYCO_HOME = tmpHome;
    });

    afterEach(() => {
      if (priorEnv === undefined) delete process.env.MYCO_HOME;
      else process.env.MYCO_HOME = priorEnv;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    });

    it('caches the machine ID to ~/.myco/machine_id', () => {
      const id = getMachineId();
      const cached = fs.readFileSync(path.join(tmpHome, 'machine_id'), 'utf-8').trim();
      expect(cached).toBe(id);
    });

    it('reads from existing cache file', () => {
      const fakeId = 'testuser_abcd1234';
      fs.writeFileSync(path.join(tmpHome, 'machine_id'), fakeId, 'utf-8');
      const id = getMachineId();
      expect(id).toBe(fakeId);
    });
  });
});
