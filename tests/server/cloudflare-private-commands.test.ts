import { expect, it } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CloudflareAuthenticationError, putStoreSecret, putWorkerSecretValue, putWorkerSecrets, importCloudflareDatabase } from '@myco/server/cloudflare.js';
import { CommandTimedOut, type CommandRunner } from '@myco/server/runner.js';

it('withholds private command output on both process rejection and provider failure for every secret writer and SQL import', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-private-commands-'));
  try {
    for (const throws of [false, true]) {
      const runner: CommandRunner = { async run(_command, args, options) {
        if (_command === 'node') return { code: 0, stdout: 'v26.0.0', stderr: '' };
        if (args.includes('--version')) return { code: 0, stdout: '4.126.0', stderr: '' };
        expect(args.join(' ')).not.toContain('synthetic-private');
        expect(options?.env).toMatchObject({ CLOUDFLARE_ACCOUNT_ID: 'fixture', WRANGLER_WRITE_LOGS: 'false', WRANGLER_LOG: 'log', WRANGLER_LOG_SANITIZE: 'true' });
        if (throws) throw new Error('synthetic-private-provider-exception');
        return { code: 1, stdout: 'synthetic-private-stdout', stderr: 'synthetic-private-stderr' };
      } };
      const options = { accountId: 'fixture', configDir: root, runner };
      const actions = [
        () => putStoreSecret({ ...options, storeId: 'store', name: 'key', value: 'synthetic-private-key' }),
        () => putWorkerSecretValue({ ...options, workerName: 'fixture', name: 'SESSION_SECRET', value: 'synthetic-private-session' }),
        () => putWorkerSecrets({ ...options, workerName: 'fixture', mycoHome: root }, { GITHUB_CLIENT_ID: 'fixture', GITHUB_CLIENT_SECRET: 'synthetic-private-github' }),
        () => importCloudflareDatabase({ ...options, databaseName: 'fixture', file: '/fixture/snapshot.sql' }),
      ];
      for (const action of actions) {
        let failure: unknown;
        try { await action(); } catch (error) { failure = error; }
        expect(String(failure)).toContain('provider output was withheld');
        expect(String(failure)).not.toContain('synthetic-private');
        expect(failure).not.toHaveProperty('cause');
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('reports the provider\'s error code, status and phrases from a failed import without any statement or stored value', async () => {
  const runner: CommandRunner = { async run() {
    return { code: 1, stdout: '🌀 Executing on remote database fixture (8f1d6a3c-0b2e-4c5d-9e7f-1a2b3c4d5e6f):\n🚣 Executed 812 queries in 1450.5ms (0 rows read, 1624 rows written)',
      stderr: '\u001b[31m✘ [ERROR]\u001b[0m A request to the Cloudflare API (/accounts/0123abcd/d1/database/8f1d6a3c-0b2e-4c5d-9e7f-1a2b3c4d5e6f/import) failed.\n\n'
        + "  Statement too long: INSERT INTO spores VALUES('synthetic-private-value') SQLITE_TOOBIG [code: 7500] (HTTP 413)\n"
        + '  D1 DB exceeded its CPU time limit and was reset.\n  synthetic-private-tail' };
  } };
  const failure = await importCloudflareDatabase({ accountId: 'fixture', configDir: os.tmpdir(), runner, databaseName: 'fixture', file: '/fixture/snapshot-0001.sql' }).catch((error: unknown) => error);
  const said = String(failure);
  for (const fact of ['exit 1', '(/accounts/<id>/d1/database/<id>/import)', 'code 7500', 'HTTP 413', 'SQLITE_TOOBIG',
    '"Statement too long"', 'D1 DB exceeded its CPU time limit and was reset.', 'Executed 812 queries']) expect(said).toContain(fact);
  expect(said).not.toContain('synthetic-private');
  expect(said).not.toContain('INSERT');
});

it('lets no character of a provider line shaped like a diagnostic reach a failed private command\'s message', async () => {
  const marker = 'Zqmarkerzq', lower = marker.toLowerCase(), upper = marker.toUpperCase();
  const hostile = [
    `A request to the Cloudflare API (/${lower}) failed.`,
    `A request to the Cloudflare API (/accounts/${marker}/d1/${marker} ${marker}/import?${marker}) failed.`,
    `🌀 Processed ${marker} queries.`,
    `🚣 Executed ${marker} queries in ${marker}ms (${marker} rows read, ${marker} rows written)`,
    `The API responded with a "Retry-After" header indicating you should wait ${marker} second(s) before retrying.`,
    `[code: ${marker}] [code: 1${'0'.repeat(9)}] HTTP ${marker} status: 4040 SQLITE_${upper} D1_${upper} UND_ERR_${upper} E${upper} ${marker}Statement too long${marker}`,
    `${marker} [code: 10000] A request to the Cloudflare API (/accounts/${marker}/${lower}) failed. Are you missing the \`User->${marker}->Read\` permission?`,
  ];
  const answers: CommandRunner['run'][] = [
    ...hostile.map((line): CommandRunner['run'] => async () => ({ code: 1, stdout: line, stderr: `✘ [ERROR] ${line}` })),
    async () => { throw new Error(marker); },
    async () => { throw new CommandTimedOut('npx', [marker], 60_000); },
  ];
  for (const run of answers) {
    const failure = await importCloudflareDatabase({ accountId: 'fixture', configDir: os.tmpdir(), runner: { run }, databaseName: 'fixture', file: '/fixture/snapshot-0001.sql' })
      .catch((error: unknown) => error as Error);
    expect([String(failure), JSON.stringify(failure), failure!.stack].join('\n').toLowerCase()).not.toContain(lower);
  }
});

it('keeps 10000 permission guidance without retaining private provider output in the error object', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-private-auth-'));
  try {
    const runner: CommandRunner = { async run() {
      return { code: 1, stdout: 'synthetic-private-stdout', stderr: 'Authentication error [code: 10000] synthetic-private-stderr' };
    } };
    let failure: unknown;
    try {
      await putStoreSecret({ accountId: 'fixture', configDir: root, runner, storeId: 'store', name: 'key', value: 'synthetic-private-key' });
    } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(CloudflareAuthenticationError);
    expect(String(failure)).toContain('Secrets Store');
    expect(String(failure)).toContain('10000');
    expect(JSON.stringify(failure)).not.toContain('synthetic-private');
    expect(failure).not.toHaveProperty('cause');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

it('retains the endpoint and Wrangler permission hint while redacting credential fragments from every error surface', () => {
  const token = 'q7Zp9Kv2Mx8Rn5Wy3Hd6Ts4Ua1Bc0LfQ';
  const failure = new CloudflareAuthenticationError('npx', ['--no-install', 'wrangler', 'vectorize', 'list'], {
    code: 1, stdout: 'synthetic-private-stdout',
    stderr: `A request to the Cloudflare API (/accounts/fixture/vectorize/${token.slice(0, 6)}?token=${token}) failed.
Authentication error [code: 10000]
Are you missing the \`User->Memberships->Read\` permission?
synthetic-private-stderr ${token}`,
  }, { CF_API_TOKEN: token }, 'fixture');
  expect(String(failure)).toContain('Endpoint: /accounts/fixture/vectorize/[redacted]');
  expect(String(failure)).toContain('User->Memberships->Read');
  expect(String(failure)).toContain('CF_API_TOKEN in the environment');
  const surfaces = [String(failure), JSON.stringify(failure), failure.stack ?? ''].join('\n');
  expect(surfaces).not.toContain('synthetic-private');
  for (let index = 0; index <= token.length - 4; index++) {
    expect(surfaces).not.toContain(token.slice(index, index + 4));
  }
});
