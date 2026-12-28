import { globalFetchDouble } from '../helpers/global-fetch.js';
import { fakeWranglerRunner } from '../server/helpers/wrangler.js';
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run } from '@myco/cli/server.js';
import { createLocalDeployment, DEFAULT_LOCAL_RECORD, resolveLocalPaths } from '@myco/server/local.js';
import { writeDeploymentRecord } from '@myco/server/cloudflare.js';
import type { CommandRunner } from '@myco/server/runner.js';
import { SERVER_SCHEMA_VERSION } from '@myco-server-worker/constants.js';

let root: string;
let previous: Record<string, string | undefined>;
let cwd: string;
let sqlite: Database;
const captureLog = () => spyOn(console, 'log').mockImplementation(() => {});
let log: ReturnType<typeof captureLog>;
let fetchSpy: ReturnType<typeof spyOn>;
let failRead: boolean;
const ACCOUNT = 'a'.repeat(32);
const DB = '11111111-2222-4333-8444-555555555555';
const runner: CommandRunner = fakeWranglerRunner({ async run(_command, args) {
  const command = args.slice(2).join(' ');
  let stdout: string;
  if (command === '--version') stdout = '4.126.0';
  else if (command === 'whoami --json') stdout = 'OAuth fixture';
  else if (command.startsWith('deployments list')) stdout = `Version ID: ${DB}`;
  else if (command === 'auth token --json') {
    stdout = JSON.stringify({ type: 'oauth', token: 'test-only-operator' });
  }
  else if (command.startsWith('d1 execute')) stdout = JSON.stringify([{ success: true, results: [{ value: String(SERVER_SCHEMA_VERSION) }] }]);
  else throw new Error(`Unexpected fake command: ${command}`);
  return { code: 0, stdout, stderr: '' };
} });

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-prompt-reference-status-'));
  const env: Record<string, string | undefined> = { HOME: `${root}/home`, CODEX_HOME: `${root}/codex`, CLAUDE_CONFIG_DIR: `${root}/claude`, XDG_CONFIG_HOME: `${root}/config`, MYCO_HOME: `${root}/myco`, TMPDIR: `${root}/tmp`, LOCALAPPDATA: `${root}/local`,
    CLOUDFLARE_API_TOKEN: undefined, CLOUDFLARE_API_KEY: undefined, CLOUDFLARE_EMAIL: undefined,
    CF_API_TOKEN: undefined, CF_API_KEY: undefined, CF_EMAIL: undefined };
  previous = Object.fromEntries(Object.keys(env).map(k => [k, process.env[k]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else { fs.mkdirSync(value, { recursive: true }); process.env[key] = value; }
  }
  cwd = process.cwd();
  process.chdir(root);
  const paths = resolveLocalPaths();
  createLocalDeployment(DEFAULT_LOCAL_RECORD, { library: null, vec0: null }, paths);
  sqlite = new Database(paths.databasePath);
  failRead = false;
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(globalFetchDouble(async (input, init) => {
    const url = String(input);
    if (url.endsWith('/health')) return new Response('ok');
    expect(url).toBe(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${DB}/query`);
    type Query = { sql: string; params?: never[] };
    const body = JSON.parse(String(init?.body)) as Query | { batch: Query[] };
    const queries = 'batch' in body ? body.batch : [body];
    if (failRead) return Response.json({ success: false, errors: [{ code: 7500, message: 'query refused' }] }, { status: 400 });
    const result = sqlite.transaction(() => queries.map(({ sql, params = [] }) =>
      ({ success: true, results: sqlite.query(sql).all(...params), meta: { changes: 0 } })))();
    return Response.json({ success: true, result });
  }));
  log = captureLog();
  writeDeploymentRecord({ accountId: ACCOUNT, workerName: 'myco-server', databaseName: 'myco-server', databaseId: DB, bucketName: 'b', versionId: DB, deployedAt: '2026-10-20T00:00:00Z' });
});
afterAll(() => {
  log.mockRestore();
  fetchSpy.mockRestore();
  sqlite.close();
  process.chdir(cwd);
  for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  fs.rmSync(root, { recursive: true, force: true });
});

describe('hosted hook placement status', () => {
  const target = 'cloudflare';
  async function status() {
    log.mockClear();
    await run(['status', '--target', target], { runner, fetchImpl: globalThis.fetch, readRetry: { sleep: async () => {} } });
    return log.mock.calls.flat().map(String).find(line => line.includes('Context deliveries not placed on a turn'));
  }
  it('counts an unplaced record once and distinguishes an unavailable count', async () => {
    const now = Date.now();
    sqlite.run("INSERT INTO projects(project_id,name,created_at) VALUES ('p','P',1)");
    sqlite.run(`INSERT INTO transcripts(project_id,transcript_id,session_id,machine_id,agent,size,parsed_offset,first_received_at,last_received_at,token_id,role,parsed_through_at)
      VALUES ('p','tx','s','m','codex',100,100,1,1,'t','primary',?)`, [now]);
    sqlite.run(`INSERT INTO spore_injections(project_id,id,session_id,prompt_id,prompt_hash,spore_ids,ask_protocol,asked_at,created_at,delivered_prompt_id,delivered_at)
      VALUES ('p','r','s','missing','h','[]','v1',?,?,'missing-delivery',?)`, [now - 10, now - 5, now - 8]);
    expect(await status()).toBe('  Context deliveries not placed on a turn (7 UTC days): 1 (0 named no prompt, 1 named a prompt not held)');

    failRead = true;
    const line = await status();
    expect(line).toContain('  Context deliveries not placed on a turn (7 UTC days): unavailable — ');
    expect(line).toContain('query refused');
  });
});

it('refuses hosted status under a different --account-id before querying', async () => {
  log.mockClear();
  fetchSpy.mockClear();
  const exit = spyOn(process, 'exit').mockImplementation(() => { throw new Error('fixture exit'); });
  const error = spyOn(console, 'error').mockImplementation(() => {});
  try {
    await expect(run(['status', '--target', 'cloudflare', '--account-id', 'b'.repeat(32)], { runner, fetchImpl: globalThis.fetch, readRetry: { sleep: async () => {} } })).rejects.toThrow('fixture exit');
    expect(log.mock.calls.flat().map(String).some(line => line.includes('Context deliveries not placed on a turn'))).toBe(false);
    expect(error.mock.calls.flat()).toContain('status refused: selected account does not match the deployment record');
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    exit.mockRestore();
    error.mockRestore();
  }
});
