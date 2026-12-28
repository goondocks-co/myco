/**
 * The Deployment a machine runs itself: its directory, its settings, and the
 * options a start reads from them.
 *
 * `tests/myco-server/selfhosted/binary-target.test.ts` proves the server serves
 * what these options describe. This proves the settings that reach it are
 * settings that can serve — a record that would establish no caller identity is
 * refused where it is written, rather than at the first request.
 */
import { afterAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, statSync, writeFileSync } from "../support/fenced-fs.mjs";
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_LOCAL_RECORD,
  LocalRecordUnreadable,
  assertRecordServable,
  ensureLocalSecrets,
  readLocalRecord,
  readLocalSecrets,
  resolveLocalPaths,
  writeLocalRecord,
} from '@myco/server/local.js';
import { optionsFromRecord } from '@myco/server/local-run.js';

const homes: string[] = [];
afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

const home = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'myco-local-home-'));
  homes.push(root);
  return root;
};

describe('the Deployment directory', () => {

  it('keeps the settings and the secrets readable only by their owner', () => {
    const paths = resolveLocalPaths(home());
    writeLocalRecord(DEFAULT_LOCAL_RECORD, paths);
    ensureLocalSecrets(paths);
    for (const file of [paths.recordFile, paths.secretsFile]) {
      expect({ file, mode: statSync(file).mode & 0o777 }).toEqual({ file, mode: 0o600 });
    }
  });

  it('generates what it seals its own store under, once, and keeps it across a second create', () => {
    const paths = resolveLocalPaths(home());
    writeLocalRecord(DEFAULT_LOCAL_RECORD, paths);

    expect(ensureLocalSecrets(paths).sort()).toEqual(['SECRET_WRAP_KEY', 'SESSION_SECRET']);
    const first = readLocalSecrets(paths);
    expect(first.SECRET_WRAP_KEY!.length).toBeGreaterThan(0);

    // A regenerated wrapping key makes every credential the Deployment already
    // holds undecryptable, so a second create must leave it alone.
    expect(ensureLocalSecrets(paths)).toEqual([]);
    expect(readLocalSecrets(paths)).toEqual(first);
  });

  it('refuses settings it cannot read rather than serving a default Deployment', () => {
    const paths = resolveLocalPaths(home());
    writeLocalRecord(DEFAULT_LOCAL_RECORD, paths);
    writeFileSync(paths.recordFile, 'not json');
    expect(() => readLocalRecord(paths)).toThrow(LocalRecordUnreadable);
  });
});

describe('settings a start can serve', () => {
  it('refuses a proxy source that establishes no identity', () => {
    expect(() => assertRecordServable({ ...DEFAULT_LOCAL_RECORD, sourceFrom: 'proxy' }))
      .toThrow(/trustedHeader/);
    expect(() => assertRecordServable({ ...DEFAULT_LOCAL_RECORD, sourceFrom: 'proxy', trustedHeader: 'x-forwarded-for', trustedHops: 0 }))
      .toThrow(/trustedHops/);
    expect(() => assertRecordServable({ ...DEFAULT_LOCAL_RECORD, sourceFrom: 'proxy', trustedHeader: 'x-forwarded-for' }))
      .not.toThrow();
  });

  it('takes the caller address from the socket by default, which no caller can forge', () => {
    const paths = resolveLocalPaths(home());
    const options = optionsFromRecord(DEFAULT_LOCAL_RECORD, paths);
    expect({ sourceFrom: options.sourceFrom, bind: options.bind, transport: options.transport })
      .toEqual({ sourceFrom: 'socket', bind: 'loopback', transport: 'loopback' });
  });
});
