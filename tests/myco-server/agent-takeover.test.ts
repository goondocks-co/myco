import { expect, it } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from '../support/fenced-fs.mjs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { offerOf, withInstallationVerdicts } from '@myco/runner/detect.js';
import { claimNextRun, endLeasedRun } from '@myco-server-worker/core/harness.js';
import { evaluateExecution } from '@myco-server-worker/core/worker-selection.js';
import { settingsWriter } from '@myco-server-worker/core/settings.js';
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
    const writer = settingsWriter(db);
    await writer.setLeaf('worker.harness', 'claude-code', 'member', NOW + DAY + 1);
    await writer.setLeaf('worker.harness_fallback', ['codex'], 'member', NOW + DAY + 1);

    const learn = await claimNextRun(carding.env, { principal: carding.principal, harnesses: offered, capabilities: WORKER_CAPABILITIES, now: NOW + DAY + 2 });
    expect(learn).toMatchObject({ claimed: true, run: { task: 'extract-curate', harness: 'codex', profile: { model: 'gpt-6.2-sol' } } });
    if (!learn.claimed) return;
    const row = (await db.prepare('SELECT runner_payer AS payer, runner_fallback_reason AS moved FROM agent_run_attempts WHERE run_id = ?').bind(learn.run.id).first<{ payer: string; moved: string }>())!;
    expect(parseRunFallback(row.moved).movedFrom).toBe('agent_signed_out:claude-code');
    expect(runPaymentWords({ payer: 'own', movedFrom: parseRunFallback(row.moved).movedFrom })).toBe('Paid by the runner’s own sign-in. Not the first choice, Claude Code: The background service on its runner has no working sign-in for Claude Code. A terminal there can still look signed in. Run claude, then /login on this runner. Or have Myco pay with a stored key instead, under Settings → Models → Paid by.');
  });
});

it('offers a Codex the runner would refuse to launch as unavailable, with why, and the claim passes it over for that reason', async () => {
  const codex = standaloneCodex(true);
  const detected = await withInstallationVerdicts([{ id: 'codex', installed: true, authenticated: true }], codex.env, codex.context);
  const [offer] = offerOf(detected).offered;
  expect(offer).toMatchObject({ id: 'codex', authenticated: false, unavailableReason: 'installation_refused', signInFailure: { hint: expect.stringContaining('Codex') } });
  const settings = new Map([['worker.harness', '"codex"']]);
  const evaluation = await evaluateExecution('extract-curate', [offer!], settings, async () => { throw new Error('a refused agent must not open a login'); });
  expect(evaluation).toEqual({ selected: null, passed: [{ agent: 'codex', login: 'own', reason: 'installation_refused:codex' }] });
});

it('gives a coded reason, not a failing run, when the runner’s own model list lacks Codex’s default, and a model the owner set wins', async () => {
  const offers = [{ id: 'codex', installed: true, authenticated: true, profile: { model: 'flag' as const, efforts: ['low', 'medium', 'high'] } }];
  const facts = { capabilities: WORKER_CAPABILITIES, models: { codex: ['gpt-6.1-sol'] } };
  const login = async () => ({ login: {} });
  expect((await evaluateExecution('extract-curate', offers, new Map(), login, undefined, undefined, facts)).passed)
    .toEqual([{ agent: 'codex', login: 'own', reason: 'model_not_offered:codex:gpt-6.2-sol' }]);
  // Reached after a refused stored key, the runner's own sign-in meets the same model check.
  const keyRefused = async (_agent: string, plan: { kind: string }) => plan.kind === 'deployment' ? { reason: 'credential_unavailable:codex' } : { login: {} };
  expect(await evaluateExecution('extract-curate', offers, new Map(), keyRefused, { codex: 'stored-first' }, undefined, facts)).toEqual({ selected: null, passed: [
    { agent: 'codex', login: 'stored', reason: 'credential_unavailable:codex' }, { agent: 'codex', login: 'own', reason: 'model_not_offered:codex:gpt-6.2-sol' }] });
  // Claude Code's default is a family name, which a list of dated ids never holds: it still runs.
  expect((await evaluateExecution('extract-curate', [{ ...offers[0]!, id: 'claude-code' }], new Map(), login, undefined, undefined,
    { ...facts, models: { 'claude-code': ['claude-sonnet-5-5'] } })).selected).toMatchObject({ harness: 'claude-code' });
  const chosen = new Map([['agent.reasoning_map.codex.default', '"gpt-6.1-sol"']]);
  expect((await evaluateExecution('extract-curate', offers, chosen, login, undefined, undefined, facts)).selected).toMatchObject({ harness: 'codex', profile: { model: 'gpt-6.1-sol' } });
});
