import { expect, test, type Page } from '@playwright/test';
import path from 'node:path';
import { expectAxeClean, expectFits, expectNoRawIds, expectQuiet, openPage, shoot } from './checks';
import { screensEnv } from './env';

const SHOTS = path.resolve('target/ui-screens/shots/agent-work');
const SIGNED_OUT = 'The background service on work-laptop has no working sign-in for Claude Code. A terminal there can still look signed in. Open a GUI Terminal on this Mac, run claude, then /login. Or store a key for it in Settings → Connections, which does not run out the way a sign-in can.';
const passed = [{ agent: 'claude-code', reason: 'agent_signed_out:claude-code', words: SIGNED_OUT }];
/** Claude Code signed out on work-laptop, Codex signed in there and taking the work. */
const PAYERS = {
  agents: [
    { agent: 'claude-code', storedUsable: false, runners: [{ id: 'rn_laptop', name: 'work-laptop', choice: 'own' }] },
    { agent: 'codex', storedUsable: false, runners: [{ id: 'rn_laptop', name: 'work-laptop', choice: 'own' }] },
  ],
  today: [{ id: 'rn_laptop', name: 'work-laptop', connected: true, agent: 'codex', work: [
    ...['extract-curate', 'turn-cards', 'canopy-map'].map((task) => ({ task, next: 'codex', payer: 'own', passed, ...(task === 'extract-curate' ? { running: 'codex' } : {}) })),
    ...['curate-spores', 'curate-plans'].map((task) => ({ task, next: null, passed })),
  ] }],
  fixed: [{ agent: 'claude-code', tasks: ['curate-spores', 'curate-plans'] }],
};

/** The server's own settings with Claude Code chosen and Codex as its backup. */
async function withChoices(page: Page): Promise<void> {
  await page.route('**/api/settings', async (route) => {
    const answer = await (await route.fetch()).json() as { leaves: Array<Record<string, unknown>> };
    const set = { 'worker.harness': 'claude-code', 'worker.harness_fallback': ['codex'] } as Record<string, unknown>;
    answer.leaves = answer.leaves.map((leaf) => typeof leaf.leaf === 'string' && leaf.leaf in set
      ? { ...leaf, configured: true, value: set[leaf.leaf], stored: set[leaf.leaf], effective: set[leaf.leaf], effectiveValue: set[leaf.leaf], source: 'configured' } : leaf);
    await route.fulfill({ json: answer });
  });
  await page.route('**/api/runners/agents', (route) => route.fulfill({ json: PAYERS }));
}

for (const viewport of ['desktop', 'phone'] as const) {
  test(`work that needs an agent, Codex taking over · ${viewport}`, async ({ browser }) => {
    const opened = await openPage(browser, { path: '/settings/models#workers', viewport, mode: 'light', cookie: screensEnv('ownerCookie') });
    const { page } = opened;
    try {
      await withChoices(page);
      await page.reload();
      const card = page.locator('section#workers');
      await expect(card.locator('[data-agent-note]')).toHaveText('Myco uses the first one that can run: Claude Code, then Codex. If it can’t, work moves to the next one by itself, and moves back when the first can run again. Merging notes and merging plans always use Claude Code; another agent can’t take them over.');
      await expect(card.getByRole('list', { name: 'Backup agents' })).toContainText('Codex');
      const works = card.locator('[data-who-works]');
      await expect(works).toContainText('Learning from sessions: Codex is running it now.');
      await expect(works).toContainText('Turn summaries, the code map: Codex takes it next, using the Codex sign-in on work-laptop.');
      await expect(works).toContainText('Merging notes, merging plans: Waits: no agent can run it here.');
      await expect(works.locator('[data-passed]')).toHaveText([`Not Claude Code: ${SIGNED_OUT}`]);
      await page.waitForLoadState('networkidle');
      await expectFits(page, viewport);
      await expectNoRawIds(page);
      await expectAxeClean(page);
      expectQuiet(opened.watch);
      await shoot(page, 'agent-work-settings', viewport, 'light', SHOTS);
    } finally { await opened.context.close(); }
  });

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
      await expect(item).toContainText('Codex took over from Claude Code on work-laptop at');
      await expect(item).toContainText('Work now uses the Codex sign-in on work-laptop, for learning from sessions and turn summaries.');
      await expectFits(page, viewport);
      await expectNoRawIds(page);
      await expectAxeClean(page);
      expectQuiet(opened.watch);
      await shoot(page, 'agent-took-over', viewport, 'light', SHOTS);
    } finally { await opened.context.close(); }
  });
}
