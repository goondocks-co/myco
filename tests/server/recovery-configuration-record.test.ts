import { describe, expect, it } from 'bun:test';
import { renderDeployConfig } from '@myco/server/deploy-config.js';
import type { DeploymentRecord } from '@myco/server/cloudflare.js';

const RECORD_FILE = '/fixture/server/cloudflare/record.json';

const minimal: DeploymentRecord = {
  accountId: 'fixture-account', workerName: 'fixture-worker', databaseName: 'fixture-db', bucketName: 'fixture-blobs',
  versionId: 'fixture-version', deployedAt: '2026-09-17T00:00:00.000Z', databaseId: 'fixture-database',
};
const full: DeploymentRecord = {
  ...minimal, storeId: 'fixture-store', url: 'https://myco.example.test/app', fleet: 3,
  vectorIndexName: 'fixture-vectors', wrapKeySecretName: 'fixture-wrap', recoveryBucketName: 'fixture-recovery',
};

/** The bindings a rendered deploy config gives the Worker. */
const renderedVars = (record: DeploymentRecord): Record<string, string> =>
  (Bun.TOML.parse(renderDeployConfig(record, RECORD_FILE)) as { vars: Record<string, string> }).vars;

describe('recoveryConfigurationOf', () => {

  it('renders public record metadata only: nothing a record carries beyond its public fields reaches the rendered configuration', () => {
    const record = { ...full, unexpectedCredential: 'sentinel-record-secret' } as DeploymentRecord;
    const rendered = renderedVars(record).MYCO_RECOVERY_CONFIGURATION!;
    expect(rendered).not.toContain('sentinel-record-secret');
    for (const value of ['fixture-account', 'fixture-database', 'fixture-recovery', 'fixture-store', 'https://myco.example.test/app']) expect(rendered).toContain(value);
  });
});
