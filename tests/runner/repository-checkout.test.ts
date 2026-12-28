import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareRepositoryCheckout, RepositoryCheckoutError, repositoryUrl } from '@myco/runner/repository-checkout.js';
import { prepareWorkerCheckout } from '@myco/runner/repository.js';
import { writeRunDir, discardRunDir } from '@myco/runner/mcp-config.js';
import { beginRunProcess, retryPendingRunDirectoryDiscards } from '@myco/runner/run-directory.js';

import { gitRepositoryFixture, GIT_READ_CREDENTIAL, tokenRevocations } from '../helpers/git-repository.js';

let fixture: Awaited<ReturnType<typeof gitRepositoryFixture>>;
let home: string;
let repo: string;
let gitPath: string;
let first: string;
let second: string;
let url: string;
const token = GIT_READ_CREDENTIAL.token;
const git = (...args: string[]) => fixture.git(...args);

beforeAll(async () => {
  fixture = await gitRepositoryFixture();
  ({ home, repo, gitPath, first, second, url } = fixture);
}, 20_000);

afterAll(async () => { await fixture?.dispose(); });

const request = () => ({ url, branch: 'main', credential: { username: 'reader', token }, gitPath, signal: AbortSignal.timeout(15_000) });

describe('committed repository checkout', () => {

  it('checks out the commit pinned for the run even when the branch has advanced', async () => {
    const checkout = await prepareRepositoryCheckout({ ...request(), pin: async (resolved) => { expect(resolved).toBe(second); return first; } });
    try {
      expect(checkout.commit).toBe(first);
      expect(checkout).not.toHaveProperty('digests');
      expect(await readFile(join(checkout.root, 'AGENTS.md'), 'utf8')).toBe('First committed rules.');
      const config = await readFile(join(checkout.root, '.git/config'), 'utf8');
      expect(config).not.toContain(token);
      expect(config).not.toContain('reader');
    } finally { await checkout.dispose(); }
    await expect(access(checkout.root)).rejects.toThrow();
  });

  it('uses a fresh workspace and committed content for each run', async () => {
    const a = await prepareRepositoryCheckout({ ...request(), pin: async (commit) => commit });
    const b = await prepareRepositoryCheckout({ ...request(), commit: first, pin: async (commit) => commit });
    try {
      expect(a.root).not.toBe(b.root);
      expect(a.commit).toBe(second);
      expect(b.commit).toBe(first);
      await writeFile(join(a.root, 'AGENTS.md'), 'task-local change');
      expect(await readFile(join(b.root, 'AGENTS.md'), 'utf8')).toBe('First committed rules.');
    } finally { await Promise.all([a.dispose(), b.dispose()]); }
  });

  it('revokes a token it received when the run is stopped before checkout starts', async () => {
    const controller = new AbortController();
    const github = tokenRevocations();
    await expect(prepareWorkerCheckout({ url, branch: 'main', historyDepth: 1 }, home, controller.signal, async () => {
      controller.abort();
      return { repository: { url, branch: 'main', remote: url, expiresAt: Date.now() + 3_600_000, credential: { username: 'x-access-token', token } } };
    }, { gitPath, fetchImpl: github.fetchImpl })).rejects.toThrow();
    expect(github.revoked).toEqual([token]);
  });

  it('preserves worker checkout files until their registered harness owner exits', async () => {
    const allocation = await mkdtemp(join(tmpdir(), 'myco-worker-checkout-'));
    const { scratchDir } = writeRunDir(allocation, 'run_owned_checkout', { serverUrl: 'https://server.example.test', runToken: 'synthetic-run-token', projectId: 'project_fixture' });
    const answer = async (input: Record<string, unknown>) => input.commit === undefined
      ? { repository: { url, branch: 'main', remote: url, expiresAt: Date.now() + 3_600_000, credential: { username: 'reader', token } } }
      : { pin: { url, branch: 'main', commit: input.commit } };
    const checkout = await prepareWorkerCheckout({ url, branch: 'main', historyDepth: 1 }, scratchDir, AbortSignal.timeout(15_000), answer, { gitPath, fetchImpl: tokenRevocations().fetchImpl });
    const launch = beginRunProcess(scratchDir)!;
    const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { cwd: checkout.root, detached: process.platform !== 'win32', stdio: 'ignore', env: process.env });
    const exited = new Promise<void>((resolve) => owner.once('close', () => resolve()));
    launch.started(owner.pid!);
    try {
      await expect(checkout.dispose()).rejects.toThrow('harness owner');
      expect(await readFile(join(checkout.root, 'AGENTS.md'), 'utf8')).toBe('Second committed rules.');
    } finally {
      process.kill(process.platform === 'win32' ? owner.pid! : -owner.pid!, 'SIGKILL');
      await exited;
      retryPendingRunDirectoryDiscards();
      discardRunDir(scratchDir);
      await rm(allocation, { recursive: true, force: true });
    }
    expect(existsSync(scratchDir)).toBe(false);
  });

  it('refuses invalid credentials without exposing them', async () => {
    let message = '';
    try {
      await prepareRepositoryCheckout({ ...request(), credential: { username: 'reader', token: 'revoked-fixture-token' }, pin: async (commit) => commit });
    } catch (error) { message = (error as Error).message; }
    expect(message).toContain('Git operation failed');
    expect(message).not.toContain('revoked-fixture-token');
  });

  it('accepts only explicit HTTPS repository URLs without embedded credentials', () => {
    for (const url of ['file:///etc', 'http://example.test/repo', 'https://token@example.test/repo', 'https://example.test/repo?token=secret', 'https://example.test/']) {
      expect(() => repositoryUrl(url)).toThrow();
    }
    expect(repositoryUrl('https://example.test/team/repo.git')).toBe('https://example.test/team/repo.git');
  });
});

it('carries a bounded fetch reason with exact credentials and URL userinfo removed from stderr', async () => {
  const executable = join(home, 'git-stderr-fixture');
  const credential = { username: 'x-access-token', token: 'ghs_syntheticInstallationToken999' };
  await writeFile(executable, '#!/usr/bin/env node\n' + `
const cp = require('node:child_process');
if (process.argv.includes('fetch')) {
  const token = process.env.MYCO_GIT_TOKEN;
  process.stderr.write('fatal: Could not read source ' + token + ' https://' + process.env.MYCO_GIT_USERNAME + ':' + encodeURIComponent(token) + '@example.test/source.git Basic ' + Buffer.from(process.env.MYCO_GIT_USERNAME + ':' + token).toString('base64') + '\\n');
  process.exit(128);
}
cp.execFileSync('git', process.argv.slice(2), { stdio: 'inherit' });
`, { mode: 0o700 });
  let failure: RepositoryCheckoutError | undefined;
  try { await prepareRepositoryCheckout({ ...request(), credential, gitPath: executable, pin: async commit => commit }); }
  catch (error) { expect(error).toBeInstanceOf(RepositoryCheckoutError); failure = error as RepositoryCheckoutError; }
  expect(failure?.failure.code).toBe('other');
  expect(failure?.failure.summary).toContain('fatal: Could not read source');
  expect(failure?.failure.summary!.length).toBeLessThanOrEqual(512);
  expect(JSON.stringify(failure?.failure)).not.toContain(credential.token);
  expect(JSON.stringify(failure?.failure)).not.toContain(encodeURIComponent(credential.token));
  expect(JSON.stringify(failure?.failure)).not.toContain(credential.username);
});

it('keeps public fetch diagnostics readable and redacts unexpected URL userinfo', async () => {
  const executable = join(home, 'git-public-stderr-fixture');
  await writeFile(executable, '#!/usr/bin/env node\n' + `
const cp = require('node:child_process');
if (process.argv.includes('fetch')) {
  process.stderr.write('fatal: cannot read https://reader:shortpw@example.test/source.git');
  process.exit(128);
}
cp.execFileSync(${JSON.stringify(gitPath)}, process.argv.slice(2), { stdio: 'inherit' });
`, { mode: 0o700 });
  let failure: RepositoryCheckoutError | undefined;
  try { await prepareRepositoryCheckout({ ...request(), credential: undefined, gitPath: executable, pin: async commit => commit }); }
  catch (error) { expect(error).toBeInstanceOf(RepositoryCheckoutError); failure = error as RepositoryCheckoutError; }
  expect(failure?.failure.summary).toContain('fatal: cannot read <url>');
  expect(JSON.stringify(failure?.failure)).not.toContain('shortpw');
  expect(JSON.stringify(failure?.failure)).not.toContain('reader:');
});

it('refreshes only the connected branch and prunes old pins while preparing independent knowledge checkouts', async () => {
  const cacheRoot=join(home,'runner-cache');
  const counter=join(home,'cache-commands.json');
  const executable=join(home,'git-cache-fixture');
  await writeFile(counter,JSON.stringify({init:0,clone:0,remoteFetch:0,refspecs:[]}));
  await writeFile(executable,'#!/usr/bin/env node\n'+`
const fs=require('node:fs'),cp=require('node:child_process');
const args=process.argv.slice(2);
const counter=${JSON.stringify(counter)};
const counts=JSON.parse(fs.readFileSync(counter,'utf8'));
if(args.includes('init'))counts.init++;
if(args.includes('clone'))counts.clone++;
if(args.includes('fetch')&&args.some(arg=>arg.startsWith('https://'))){counts.remoteFetch++;counts.refspecs.push(args[args.length-1]);}
fs.writeFileSync(counter,JSON.stringify(counts));
const child=cp.spawnSync(${JSON.stringify(gitPath)},args,{stdio:'inherit'});
process.exit(child.status??1);
`,{mode:0o700});
  const checkouts: Awaited<ReturnType<typeof prepareRepositoryCheckout>>[]=[];
  git('branch','unconnected',first);
  try {
    const a=await prepareRepositoryCheckout({...request(),gitPath:executable,cacheRoot,pin:async commit=>commit});
    checkouts.push(a);
    await writeFile(join(repo,'AGENTS.md'),'Third committed rules.');
    git('commit','--quiet','-am','third');
    const third=git('rev-parse','HEAD');
    const [b,c]=await Promise.all([
      prepareRepositoryCheckout({...request(),gitPath:executable,cacheRoot,pin:async commit=>commit}),
      prepareRepositoryCheckout({...request(),gitPath:executable,cacheRoot,commit:second,pin:async commit=>commit}),
    ]);
    checkouts.push(b,c);
    expect([a.commit,b.commit,c.commit]).toEqual([second,third,second]);
    expect(await readFile(join(b.root,'AGENTS.md'),'utf8')).toBe('Third committed rules.');
    expect(await readFile(join(c.root,'AGENTS.md'),'utf8')).toBe('Second committed rules.');
    await writeFile(join(a.root,'AGENTS.md'),'local change');
    expect(await readFile(join(b.root,'AGENTS.md'),'utf8')).toBe('Third committed rules.');
    for(const checkout of checkouts) expect(existsSync(join(checkout.root,'.git/objects/info/alternates'))).toBe(false);
    const mirror=join(cacheRoot,createHash('sha256').update(url).digest('hex'),'mirror.git');
    expect(execFileSync('git',['-C',mirror,'rev-parse','--is-shallow-repository'],{encoding:'utf8'}).trim()).toBe('true');
    expect(execFileSync('git',['-C',mirror,'for-each-ref','--format=%(refname)','refs/heads/'],{encoding:'utf8'}).trim()).toBe('refs/heads/main');
    const pins=execFileSync('git',['-C',mirror,'for-each-ref','--format=%(refname)','refs/myco/pins/'],{encoding:'utf8'}).trim().split('\n');
    expect(pins).toHaveLength(1);
    expect([second,third]).toContain(pins[0]!.split('/').at(-1)!);
    expect(JSON.parse(await readFile(counter,'utf8'))).toEqual({init:1,clone:3,remoteFetch:3,refspecs:Array(3).fill('+refs/heads/main:refs/heads/main')});
    await expect(prepareRepositoryCheckout({...request(),cacheRoot:join(home,'new-runner-cache'),commit:first,pin:async commit=>commit}))
      .rejects.toMatchObject({failure:{code:'revision_missing'}});
    expect(await readFile(join(a.root,'.git/config'),'utf8')).not.toContain(token);
    const denied=prepareRepositoryCheckout({...request(),cacheRoot,credential:{username:'reader',token:'revoked-fixture-token'},pin:async commit=>commit});
    await expect(denied).rejects.toMatchObject({failure:{code:'access_refused'}});
    expect(await readFile(join(b.root,'AGENTS.md'),'utf8')).toBe('Third committed rules.');
  } finally {
    await Promise.all(checkouts.map(checkout=>checkout.dispose()));
    git('reset','--hard',second);
    git('branch','-D','unconnected');
  }
});
