import { expect, test } from '@playwright/test';
import path from 'node:path';
import { expectAxeClean, expectFits, expectNoRawIds, expectQuiet, openPage, shoot } from './checks';
import { screensEnv } from './env';

const SHOTS = path.resolve('target/ui-screens/shots/agent-work');
const SIGNED_OUT = 'The background service on work-laptop has no working sign-in for Claude Code.';

for (const viewport of ['desktop', 'phone'] as const) {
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
      await expect(item.getByRole('link', { name: 'Open Agents' })).toHaveAttribute('href', '/settings');
      await expectFits(page, viewport);
      await expectNoRawIds(page);
      await expectAxeClean(page);
      expectQuiet(opened.watch);
      await shoot(page, 'agent-took-over', viewport, 'light', SHOTS);
    } finally { await opened.context.close(); }
  });
}
