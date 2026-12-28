/**
 * The recovery configuration contract: the one reader of a hosted Deployment's recorded configuration, the one reader of
 * a recorded fleet, and the bound configuration a Deployment's own producer records, held to every setting its runtime
 * binds on its own.
 */
import { describe, expect, it } from 'bun:test';
import { readHostedRecoveryConfiguration, recordedFleet } from '@myco-server-worker/core/recovery-staging.js';
import { boundRecoveryConfiguration } from '@myco-server-worker/platform/cloudflare/recovery-export.js';

const CONFIGURATION = {
  accountId: 'a'.repeat(32), databaseId: '11111111-1111-4111-8111-111111111111', databaseName: 'fixture-db', workerName: 'fixture-worker',
  bucketName: 'fixture-blobs', recoveryBucketName: 'fixture-worker-recovery', vectorIndexName: 'fixture-vectors', wrapKeySecretName: 'fixture-wrap',
};

describe('recordedFleet', () => {
  it('reads a whole number of runtimes, and reads an absent fleet as none recorded', () => {
    expect(recordedFleet({ fleet: 3 })).toBe(3);
    expect(recordedFleet({})).toBeNull();
    expect(recordedFleet({ fleet: undefined })).toBeNull();
    expect(recordedFleet({ startedBy: 'mem_1' })).toBeNull();
  });
});

describe('readHostedRecoveryConfiguration', () => {
  it('accepts the public record, with and without its optional settings', () => {
    expect(readHostedRecoveryConfiguration(CONFIGURATION)).toEqual({ ok: true, configuration: CONFIGURATION });
    const full = { ...CONFIGURATION, storeId: 'b'.repeat(32), url: 'https://example.test', fleet: 4 };
    expect(readHostedRecoveryConfiguration(full)).toEqual({ ok: true, configuration: full });
  });

  it.each([
    ['a missing name', { ...CONFIGURATION, recoveryBucketName: undefined }],
    ['a field outside the public record', { ...CONFIGURATION, SESSION_SECRET: 'sentinel-session-secret' }],
  ])('refuses %s', (_label, value) => {
    const read = readHostedRecoveryConfiguration(value);
    expect(read.ok).toBe(false);
    expect(JSON.stringify(read)).not.toContain('sentinel-session-secret');
  });
});

describe('boundRecoveryConfiguration', () => {
  const bindings = (overrides: Record<string, string | undefined> = {}) => ({
    MYCO_RECOVERY_CONFIGURATION: JSON.stringify(CONFIGURATION),
    MYCO_RECOVERY_ACCOUNT_ID: CONFIGURATION.accountId,
    MYCO_RECOVERY_DATABASE_ID: CONFIGURATION.databaseId,
    ...overrides,
  });
  const withSettings = { ...CONFIGURATION, fleet: 4, url: 'https://myco.example.test/path' };

  it('reads a configuration that agrees with every setting the runtime binds', () => {
    expect(boundRecoveryConfiguration(bindings())).toEqual({ ok: true, configuration: CONFIGURATION });
    expect(boundRecoveryConfiguration(bindings({
      MYCO_RECOVERY_CONFIGURATION: JSON.stringify(withSettings), MYCO_FLEET: '4', MYCO_ORIGIN: 'https://myco.example.test',
    }))).toEqual({ ok: true, configuration: withSettings });
  });

  it.each([
    ['no rendered configuration', { MYCO_RECOVERY_CONFIGURATION: undefined }, 'carries no recovery configuration'],
    ['another export account', { MYCO_RECOVERY_ACCOUNT_ID: 'c'.repeat(32) }, 'another account or database'],
    ['another export database', { MYCO_RECOVERY_DATABASE_ID: '22222222-2222-4222-8222-222222222222' }, 'another account or database'],
    ['a stale recorded fleet', { MYCO_RECOVERY_CONFIGURATION: JSON.stringify({ ...CONFIGURATION, fleet: 4 }), MYCO_FLEET: '2' }, 'another fleet'],
    ['a stale recorded address', { MYCO_RECOVERY_CONFIGURATION: JSON.stringify({ ...CONFIGURATION, url: 'https://old.example.test' }), MYCO_ORIGIN: 'https://myco.example.test' }, 'another address'],
  ])('is not ready with %s', (_label, overrides, reason) => {
    const bound = boundRecoveryConfiguration(bindings(overrides));
    expect(bound.ok).toBe(false);
    expect(bound.ok ? '' : bound.reason).toContain(reason);
  });
});
