import { expect, test } from '@playwright/test';
import path from 'node:path';
import { expectAxeClean, expectFits, expectNoRawIds, expectQuiet, openPage, shoot } from './checks';
import { screensEnv } from './env';

for (const viewport of ['desktop', 'phone'] as const) {
  for (const mode of ['light', 'dark'] as const) {
    test(`stopped transcript reason on Health, which asks nobody for it · ${viewport} · ${mode}`, async ({ browser }) => {
      const opened = await openPage(browser, { path: '/status/health#needs-you', viewport, mode, cookie: screensEnv('ownerCookie') });
      const { page } = opened;
      try {
        const projects = JSON.parse(screensEnv('projects')) as Array<{ projectId: string; name: string }>;
        await page.route('**/api/signals', async (route) => {
          await route.fulfill({ json: { items: [{
            kind: 'transcripts_stopped', tone: 'warn', affects: 'sessions', standing: 'noted', projectId: projects[0]!.projectId,
            transcripts: 2, latestAt: Date.now(), reasons: { parse: 2 },
            latestDiagnostic: { branch: 'no_progress', offset: 12345, lineKind: 'tool_result' },
          }], unavailable: [] } });
        });
        // Server updates sits above the linked section, so drawing it late moves that section.
        await page.route('**/api/server/update', async (route) => {
          await new Promise((resolve) => { setTimeout(resolve, 1_500); });
          await route.continue();
        });
        await page.reload();
        const stopped = page.locator('[data-well-line="sessions"]');
        await expect(stopped).toContainText('Reading could not move past a record (tool result).');
        await expect(page.locator('section#updates [data-list-row="release"]')).toBeVisible();
        await expect(page.locator('section#needs-you')).toBeInViewport();
        await expect(page.locator('section#needs-you')).not.toContainText('couldn’t be read');
        await expectFits(page, viewport);
        await expectNoRawIds(page);
        await expectAxeClean(page);
        expectQuiet(opened.watch);
        await shoot(page, 'transcript-stop', viewport, mode, path.resolve('target/ui-screens/shots/parser-stops'));
      } finally { await opened.context.close(); }
    });
  }
}
