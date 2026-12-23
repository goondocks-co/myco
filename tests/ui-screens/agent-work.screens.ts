import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import { expectAxeClean, expectFits, expectNoRawIds, expectQuiet, openPage, shoot } from './checks';
import { screensEnv } from './env';

const SHOTS = path.resolve('target/ui-screens/shots/agent-work');
const PAID_BY = 'Or have Myco pay with a stored key instead, under Settings → Models → Paid by.';
const SIGNED_OUT = `The background service on work-laptop has no working sign-in for Claude Code. A terminal there can still look signed in. Open Terminal on work-laptop, run claude, then /login. ${PAID_BY}`;
const CODEX_SIGNED_OUT = `The background service on work-laptop has no working sign-in for Codex. A terminal there can still look signed in. Run codex login on work-laptop. ${PAID_BY}`;
const LEARNING = ['extract-curate', 'turn-cards', 'canopy-map'];
const FIXED = ['curate-spores', 'curate-plans'];
const RULE = 'Myco uses the first one that can run: Claude Code, then Codex. If it can’t, work moves to the next one by itself, and moves back when the first can run again. Merging notes and merging plans always use Claude Code; another agent can’t take them over.';

/** Claude Code and Codex chosen on work-laptop; what each could do there by itself, and who takes each kind of work now. */
function payers(claude: 'works' | 'signed-out', codex: 'works' | 'signed-out') {
  const claudePassed = claude === 'works' ? [] : [{ agent: 'claude-code', reason: 'agent_signed_out:claude-code', words: SIGNED_OUT }];
  const now = claude === 'works' ? 'claude-code' : codex === 'works' ? 'codex' : null;
  return {
    agents: ['claude-code', 'codex'].map((agent) => ({ agent, storedUsable: false, runners: [{ id: 'rn_laptop', name: 'work-laptop', choice: 'own' }] })),
    today: [{ id: 'rn_laptop', name: 'work-laptop', connected: true, agent: now, work: [
      ...LEARNING.map((task) => ({ task, next: now, ...(now === null ? {} : { payer: 'own' }), passed: claudePassed, ...(task === 'extract-curate' && now !== null ? { running: now } : {}) })),
      ...FIXED.map((task) => ({ task, next: claude === 'works' ? 'claude-code' : null, ...(claude === 'works' ? { payer: 'own' } : {}), passed: claudePassed })),
    ], chosen: [
      { agent: 'claude-code', can: claude === 'works', ...(claude === 'works' ? { payer: 'own' } : {}), passed: claudePassed },
      { agent: 'codex', can: codex === 'works', ...(codex === 'works' ? { payer: 'own' } : {}),
        passed: codex === 'works' ? [] : [{ agent: 'codex', reason: 'agent_signed_out:codex', words: CODEX_SIGNED_OUT }] },
    ] }],
    fixed: [{ agent: 'claude-code', tasks: FIXED }],
  };
}

/** The server's own settings with Claude Code chosen and Codex as its backup, and the runner standing `answer`. */
async function withChoices(page: Page, answer: ReturnType<typeof payers>): Promise<void> {
  await page.route('**/api/settings', async (route) => {
    const answer = await (await route.fetch()).json() as { leaves: Array<Record<string, unknown>> };
    const set = { 'worker.harness': 'claude-code', 'worker.harness_fallback': ['codex'] } as Record<string, unknown>;
    answer.leaves = answer.leaves.map((leaf) => typeof leaf.leaf === 'string' && leaf.leaf in set
      ? { ...leaf, configured: true, value: set[leaf.leaf], stored: set[leaf.leaf], effective: set[leaf.leaf], effectiveValue: set[leaf.leaf], source: 'configured' } : leaf);
    await route.fulfill({ json: answer });
  });
  await page.route('**/api/runners/agents', (route) => route.fulfill({ json: answer }));
}

const STATES = [
  { name: 'first agent working, backup ready', shot: 'agent-work-backup-ready', answer: payers('works', 'works'), note: RULE,
    works: ['Learning from sessions: Claude Code is running it now.', 'Turn summaries, the code map, merging notes, merging plans: Claude Code takes it next, using the Claude Code sign-in on work-laptop.'],
    backup: ['work-laptop: could take over now, using the Codex sign-in on work-laptop.'] },
  { name: 'first agent working, backup signed out', shot: 'agent-work-backup-signed-out', answer: payers('works', 'signed-out'),
    note: 'Myco uses Claude Code. If it can’t run, work waits and Myco tells you. Codex can’t run on any runner now. Merging notes and merging plans always use Claude Code; another agent can’t take them over.',
    works: ['Learning from sessions: Claude Code is running it now.'], backup: [`work-laptop: can’t take over. ${CODEX_SIGNED_OUT}`] },
  { name: 'first agent signed out, Codex taking over', shot: 'agent-work-settings', answer: payers('signed-out', 'works'), note: RULE,
    works: ['Learning from sessions: Codex is running it now.', 'Turn summaries, the code map: Codex takes it next, using the Codex sign-in on work-laptop.',
      'Merging notes, merging plans: Waits for Claude Code: only it can do this.'],
    backup: ['work-laptop: could take over now, using the Codex sign-in on work-laptop.'], passed: [`Not Claude Code: ${SIGNED_OUT}`] },
] as const;

for (const viewport of ['desktop', 'phone'] as const) {
  for (const state of STATES) {
    test(`work that needs an agent, ${state.name} · ${viewport}`, async ({ browser }) => {
      const opened = await openPage(browser, { path: '/settings/models#workers', viewport, mode: 'light', cookie: screensEnv('ownerCookie') });
      const { page } = opened;
      try {
        await withChoices(page, state.answer);
        await page.reload();
        const card = page.locator('section#workers');
        await expect(card.locator('[data-agent-note]')).toHaveText(state.note);
        const backups = card.getByRole('list', { name: 'Backup agents' });
        await expect(backups).toContainText('Codex');
        await expect(backups).not.toContainText(/stored value|restores/i);
        await expect(card.getByRole('list', { name: 'Whether Codex could take over' }).locator('li')).toHaveText([...state.backup]);
        const works = card.locator('[data-who-works]');
        for (const line of state.works) await expect(works).toContainText(line);
        if ('passed' in state) await expect(works.locator('[data-passed]')).toHaveText([...state.passed]);
        await expect(card.getByText('Paid by for Codex', { exact: true }).first()).toBeVisible();
        await expect(card).not.toContainText('billed');
        await page.waitForLoadState('networkidle');
        await expectFits(page, viewport);
        await expectNoRawIds(page);
        await expectAxeClean(page);
        expectQuiet(opened.watch);
        await shoot(page, state.shot, viewport, 'light', SHOTS);
      } finally { await opened.context.close(); }
    });
  }

  test(`Needs you says Codex took over · ${viewport}`, async ({ browser }) => {
    const opened = await openPage(browser, { path: '/status/health#needs-you', viewport, mode: 'light', cookie: screensEnv('ownerCookie') });
    const { page } = opened;
    try {
      const since = new Date(); since.setHours(21, 42, 0, 0); if (since.getTime() > Date.now()) since.setDate(since.getDate() - 1);
      await page.route('**/api/attention', (route) => route.fulfill({ json: { unavailable: [], items: [{
        kind: 'agent_took_over', tone: 'warn', runnerId: 'rn_laptop', runnerName: 'work-laptop', from: 'claude-code', to: 'codex',
        reason: 'agent_signed_out:claude-code', words: SIGNED_OUT, since: since.getTime(), runs: 3, tasks: ['extract-curate', 'turn-cards'], payer: 'own',
      }] } }));
      await page.reload();
      const item = page.locator('section#needs-you [data-needs-you-item]').filter({ hasText: 'took over' });
      await expect(item).toContainText(/Codex took over from Claude Code on work-laptop (yesterday )?at \d\d:\d\d/);
      await expect(item).toContainText('Work now uses the Codex sign-in on work-laptop, for learning from sessions and turn summaries.');
      await expectFits(page, viewport);
      await expectNoRawIds(page);
      await expectAxeClean(page);
      expectQuiet(opened.watch);
      await shoot(page, 'agent-took-over', viewport, 'light', SHOTS);
    } finally { await opened.context.close(); }
  });
}
