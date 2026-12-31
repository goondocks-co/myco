import { expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectHarnessesAsync, offerOf, withInstallationVerdicts } from '@myco/runner/detect.js';
import { claimNextRun, endLeasedRun } from '@myco-server-worker/core/harness.js';
import { setAgents } from './helpers/agents-list.js';
import { CARD_REPORT_ACTION } from '@myco-server-worker/core/run-postconditions.js';
import { PROJECT_HEADER } from '@myco-server-worker/constants.js';
import worker from '@myco-server-worker/entry/cloudflare.js';
import { WORKER_CAPABILITIES } from '@goondocks/myco-shared/repository';
import { runPaymentWords } from '@goondocks/myco-shared/agent-work';
import { parseRunFallback } from '@goondocks/myco-shared/runner-fleet';
import { cardRun, DAY, EMPTY_CARD, NOW, plainTurns } from './helpers/learning-stages.js';
import { memberHeaders } from './helpers/fixtures.js';
import { withDocumentStores } from './helpers/document-stores.js';
import { RUN_AUDIT } from '../helpers/run-audit.ts';
import { removeWhenTestsEnd } from '../support/remove-when-tests-end.js';

/**
 * Codex installed by its own installer: a bin link to the `current` link, which leads to a release folder inside the
 * login folder; `inLogin` puts the program in the login folder itself.
 */
function standaloneCodex(inLogin = false) {
  const scratch = mkdtempSync(join(tmpdir(), 'codex-standalone-'));
  removeWhenTestsEnd(scratch);
  const loginDir = join(scratch, 'codex-login');
  const standalone = join(loginDir, 'packages', 'standalone');
  const bin = inLogin ? loginDir : join(standalone, 'releases', '0.179.0-aarch64-apple-darwin', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(loginDir, 'auth.json'), '{}');
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\n');
  chmodSync(join(bin, 'codex'), 0o755);
  const links = join(scratch, 'operator', '.local', 'bin');
  if (!inLogin) {
    symlinkSync('releases/0.179.0-aarch64-apple-darwin', join(standalone, 'current'));
    mkdirSync(links, { recursive: true });
    symlinkSync(join(standalone, 'current', 'bin', 'codex'), join(links, 'codex'));
  }
  return {
    env: { PATH: inLogin ? bin : links },
    context: { runDir: join(scratch, 'run'), codexHome: join(scratch, 'run', 'codex-home'), home: join(scratch, 'operator'),
      mycoHome: join(scratch, 'myco'), codexLogin: join(loginDir, 'auth.json'), tempDirs: [join(scratch, 'temp')] },
  };
}

it('takes learning to Codex from its standalone install when Claude Code is signed out, with no model chosen, and says why', async () => {
  const codex = standaloneCodex();
  const detected = await withInstallationVerdicts([
    { id: 'claude-code', installed: true, authenticated: false },
    { id: 'codex', installed: true, authenticated: true },
  ], codex.env, codex.context);
  const { offered } = offerOf(detected);
  expect(offered.find(offer => offer.id === 'codex')).toMatchObject({ authenticated: true });
  expect(offered.find(offer => offer.id === 'codex')?.unavailableReason).toBeUndefined();

  await withDocumentStores(async (db) => {
    const carding = await cardRun(db, plainTurns(2));
    const { inputs } = await carding.readAll();
    await carding.raw({ op: 'write', cards: [...inputs.keys()].map((key) => ({ turns: [key], signal: 'high', card: EMPTY_CARD })) });
    await worker.fetch(new Request('https://myco.test/mcp', { method: 'POST', headers: memberHeaders(carding.claimed.run.runToken, { [PROJECT_HEADER]: 'project' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'myco_run', arguments: { op: 'report', action: CARD_REPORT_ACTION, summary: 'carded', audit: RUN_AUDIT } } }) }), carding.bindings as never);
    await endLeasedRun(carding.env, { principal: carding.principal, now: NOW + DAY + 1 }, { projectId: 'project', runId: carding.claimed.run.id, attemptId: carding.claimed.run.attemptId, status: 'completed' });
    await setAgents(db, [{ agent: 'claude-code' }, { agent: 'codex' }], NOW + DAY + 1);

    const learn = await claimNextRun(carding.env, { principal: carding.principal, harnesses: offered, capabilities: WORKER_CAPABILITIES, now: NOW + DAY + 2 });
    expect(learn).toMatchObject({ claimed: true, run: { task: 'extract-curate', harness: 'codex', profile: { model: 'gpt-6.2-sol' } } });
    if (!learn.claimed) return;
    const row = (await db.prepare('SELECT runner_payer AS payer, runner_fallback_reason AS moved FROM agent_run_attempts WHERE run_id = ?').bind(learn.run.id).first<{ payer: string; moved: string }>())!;
    expect(parseRunFallback(row.moved).movedFrom).toBe('agent_signed_out:claude-code');
    expect(runPaymentWords({ payer: 'own', movedFrom: parseRunFallback(row.moved).movedFrom })).toBe('Paid by the runner’s own sign-in. Not the first choice, Claude Code: The background service on its runner has no working sign-in for Claude Code. A terminal there can still look signed in. Run claude, then /login on this runner. Or give it a login of Myco’s own under Settings → Agents.');
  });
});

it('offers no agent whose Windows command file does not say what it starts, whatever its sign-in', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'agent-commands-'));
  removeWhenTestsEnd(bin);
  const commands = { opencode: '@"C:\\Program Files\\Volta\\volta.exe" run %~n0 %*', codex: '@volta run codex %*', claude: '@volta run claude %*' };
  for (const [name, text] of Object.entries(commands)) writeFileSync(join(bin, `${name}.cmd`), text);
  const context = { runDir: join(bin, 'runs'), codexHome: join(bin, 'runs', 'codex-home') };
  // A fault in Codex's own check changes nothing for the others.
  const broken = { locate: () => { throw new Error('unreadable'); } };
  const offers = async () => offerOf(await withInstallationVerdicts(await detectHarnessesAsync(['claude-code', 'codex', 'opencode'], undefined,
    { credentialBytes: true, find: async (binary) => join(bin, `${binary}.cmd`) }), {}, context, broken)).offered;
  const refused = await offers();
  expect(refused.map(({ id }) => id).sort()).toEqual(['claude-code', 'codex', 'opencode']);
  for (const offer of refused) {
    expect(offer).toMatchObject({ installed: true, authenticated: false, unavailableReason: 'installation_refused' });
    expect(offer.signInFailure?.hint).toContain('.cmd');
  }
  // One that cannot be read starts nothing either.
  rmSync(join(bin, 'claude.cmd'));
  mkdirSync(join(bin, 'claude.cmd'));
  for (const name of ['opencode', 'codex']) {
    writeFileSync(join(bin, `${name}.js`), '');
    writeFileSync(join(bin, `${name}.cmd`), `"%_prog%"  "%dp0%\\${name}.js" %*`);
  }
  const reasons = Object.fromEntries((await offers()).map(({ id, unavailableReason, signInFailure }) => [id, unavailableReason && signInFailure?.hint]));
  expect(reasons).toEqual({ 'claude-code': expect.stringContaining('claude.cmd'), codex: expect.stringContaining('unreadable'), opencode: undefined });
  // A read that ends before its answer says nothing of the agent.
  const [late] = await detectHarnessesAsync(['opencode'], AbortSignal.abort(), { credentialBytes: true, find: async (binary) => join(bin, `${binary}.cmd`) });
  expect(late).toMatchObject({ installed: true, authenticated: false, error: expect.any(String) });
  expect(late!.unavailableReason).toBeUndefined();
});
